//! Bound wire buffers, expanded work and retained transcripts independently.
//! A queued frame cannot consume the workspace needed to finish an active turn.
use crate::decompress::{DecompressError, decompress_with_budget};
use axum::body::Body;
use axum::response::Response;
use bytes::Bytes;
use gateway_ir::WireProtocol;
use parking_lot::Mutex;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::Relaxed};
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant};

pub(super) const BUSY: &str = "large_request_busy";
pub(super) const MESSAGE: &str = "Request memory is busy. Retry later.";
const MIB: usize = 1024 * 1024;
const WAIT: Duration = Duration::from_secs(2);
const SMALL: usize = MIB;
const FACTOR: usize = 12;
const DEFAULT_LIMIT: usize = 6 * 1024 * MIB;

fn read_counter(name: &str) -> Option<usize> {
    std::fs::read_to_string(format!("/sys/fs/cgroup/{name}"))
        .ok()?
        .trim()
        .parse()
        .ok()
}

#[derive(Debug)]
struct Pool {
    limit: usize,
    used: AtomicUsize,
    peak: AtomicUsize,
    rejected: AtomicUsize,
}
impl Pool {
    fn new(limit: usize) -> Self {
        Self {
            limit,
            used: AtomicUsize::new(0),
            peak: AtomicUsize::new(0),
            rejected: AtomicUsize::new(0),
        }
    }
    fn acquire(&self, n: usize, small: bool) -> bool {
        let cap = if small {
            self.limit
        } else {
            self.limit - self.limit / 16
        };
        let mut current = self.used.load(Relaxed);
        loop {
            let Some(next) = current.checked_add(n).filter(|v| *v <= cap) else {
                return false;
            };
            match self
                .used
                .compare_exchange_weak(current, next, Relaxed, Relaxed)
            {
                Ok(_) => {
                    self.peak.fetch_max(next, Relaxed);
                    return true;
                }
                Err(now) => current = now,
            }
        }
    }
    fn stats(&self) -> serde_json::Value {
        serde_json::json!({"used":self.used.load(Relaxed),"limit":self.limit,"peak":self.peak.load(Relaxed),"rejected":self.rejected.load(Relaxed)})
    }
}
struct Memory {
    ingress: Pool,
    work: Pool,
    history: Pool,
    cgroup: Option<usize>,
    sample: Mutex<(Option<Instant>, usize, bool)>,
}
fn pressure(current: usize, limit: usize, previous: bool) -> bool {
    if previous {
        current > limit / 100 * 75
    } else {
        current >= limit / 100 * 85
    }
}
impl Memory {
    fn pressured(&self) -> bool {
        let Some(limit) = self.cgroup else {
            return false;
        };
        let mut state = self.sample.lock();
        if state
            .0
            .is_none_or(|t| t.elapsed() >= Duration::from_millis(100))
        {
            if let Some(current) = read_counter("memory.current") {
                state.1 = current;
                state.2 = pressure(current, limit, state.2);
            }
            state.0 = Some(Instant::now());
        }
        state.2
    }
}
static MEMORY: LazyLock<Memory> = LazyLock::new(|| {
    let cgroup = read_counter("memory.max").filter(|n| *n > 0);
    let limit = cgroup.unwrap_or(DEFAULT_LIMIT);
    Memory {
        ingress: Pool::new(limit / 8),
        work: Pool::new(limit / 16 * 9),
        history: Pool::new(limit / 8),
        cgroup,
        sample: Mutex::new((None, 0, false)),
    }
});
pub(crate) fn stats() -> serde_json::Value {
    let m = &*MEMORY;
    let pressured = m.pressured();
    serde_json::json!({"ingress":m.ingress.stats(),"work":m.work.stats(),"history":m.history.stats(),
        "memory_max":m.cgroup,"memory_current":m.sample.lock().1,"pressure":pressured})
}

#[derive(Debug)]
struct Charge {
    pool: &'static Pool,
    held: Mutex<usize>,
}
impl Charge {
    fn new(pool: &'static Pool) -> Self {
        Self {
            pool,
            held: Mutex::new(0),
        }
    }
    fn grow(&self, bytes: usize, small: bool) -> bool {
        let mut held = self.held.lock();
        if bytes <= *held {
            return true;
        }
        if (!small && MEMORY.pressured()) || !self.pool.acquire(bytes - *held, small) {
            return false;
        }
        *held = bytes;
        true
    }
    fn reduce(&self, n: usize) {
        let mut held = self.held.lock();
        if n < *held {
            self.pool.used.fetch_sub(*held - n, Relaxed);
            *held = n;
        }
    }
    fn reject(&self, stage: &'static str, bytes: usize, wait_ms: u64) {
        self.pool.rejected.fetch_add(1, Relaxed);
        tracing::warn!(
            stage,
            bytes,
            wait_ms,
            used = self.pool.used.load(Relaxed),
            limit = self.pool.limit,
            pressure = MEMORY.pressured(),
            "request memory budget exhausted"
        );
    }
}
impl Drop for Charge {
    fn drop(&mut self) {
        self.reduce(0);
    }
}

#[derive(Clone, Debug)]
pub(super) struct History(Arc<Charge>);
impl History {
    pub(super) fn new() -> Self {
        Self(Arc::new(Charge::new(&MEMORY.history)))
    }
    pub(super) fn reserve(&self, n: usize) -> bool {
        let ok = self.0.grow(n, n <= SMALL);
        if !ok {
            self.0.reject("snapshot", n, 0);
        }
        ok
    }
    pub(super) fn shrink(&self, n: usize) {
        self.0.reduce(n);
    }
}

#[derive(Debug)]
struct Reservation {
    ingress: Charge,
    work: Charge,
    busy: AtomicBool,
}
#[derive(Clone, Debug)]
pub(crate) struct LargeBody(Arc<Reservation>);
impl Default for LargeBody {
    fn default() -> Self {
        Self(Arc::new(Reservation {
            ingress: Charge::new(&MEMORY.ingress),
            work: Charge::new(&MEMORY.work),
            busy: AtomicBool::new(false),
        }))
    }
}
impl LargeBody {
    pub(super) fn receive(&self, bytes: usize, stage: &'static str) -> bool {
        if self.busy() {
            return false;
        }
        // Cover a second copy while coalescing chunked bodies or fragments.
        if self.0.ingress.grow(bytes.saturating_mul(2), bytes <= SMALL) {
            return true;
        }
        self.0.ingress.reject(stage, bytes, 0);
        self.0.busy.store(true, Relaxed);
        false
    }

    pub(super) async fn admit(&self, bytes: usize, stage: &'static str) -> bool {
        let start = tokio::time::Instant::now();
        let wanted = bytes.saturating_mul(FACTOR);
        loop {
            if self.0.work.grow(wanted, bytes <= SMALL) {
                self.0.ingress.reduce(0);
                return true;
            }
            // No upgrades waiting on each other's permits. Only an unparsed
            // queue head / HTTP body can wait, never an active dispatch.
            if wanted > self.0.work.pool.limit
                || *self.0.work.held.lock() != 0
                || start.elapsed() >= WAIT
            {
                self.0
                    .work
                    .reject(stage, bytes, start.elapsed().as_millis() as u64);
                self.0.busy.store(true, Relaxed);
                return false;
            }
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    }
    pub(super) fn media_budget(
        &self,
    ) -> impl Fn(usize) -> Result<(), gateway_upstream::GatewayError> + Send + Sync + 'static {
        let permit = self.clone();
        let base = *self.0.work.held.lock();
        move |expanded| {
            if permit
                .0
                .work
                .grow(base.saturating_add(expanded.saturating_mul(FACTOR)), false)
            {
                return Ok(());
            }
            permit.0.work.reject("remote_media", expanded, 0);
            Err(gateway_upstream::GatewayError::Blocked {
                http_status: 503,
                code: BUSY.into(),
                message: MESSAGE.to_owned(),
            })
        }
    }

    pub(super) fn committed(&self) {
        let peak = *self.0.work.held.lock();
        self.0.work.reduce(peak / FACTOR * 4);
    }
    pub(crate) fn busy(&self) -> bool {
        self.0.busy.load(Relaxed)
    }
    pub(crate) fn response(proto: WireProtocol) -> Response {
        let mut response = super::localized_error_response(proto, 503, BUSY, MESSAGE);
        response.headers_mut().insert(
            http::header::RETRY_AFTER,
            http::HeaderValue::from_static("2"),
        );
        response
    }
    pub(crate) async fn read(&self, body: Body, limit: usize) -> Result<Bytes, axum::Error> {
        use futures_util::StreamExt;
        let mut stream = body.into_data_stream();
        let mut out = Vec::new();
        let mut size = 0usize;
        while let Some(chunk) = stream.next().await {
            let chunk = chunk?;
            size = size.saturating_add(chunk.len());
            if size > limit {
                return Err(axum::Error::new("length limit exceeded"));
            }
            if !self.receive(size, "http_receive") {
                drop(out);
                self.0.ingress.reduce(0);
                // No buffering while draining. Bound both elapsed time and
                // bytes so an unbuffered proxy can read the original 503.
                let _ = tokio::time::timeout(WAIT, async {
                    while let Some(Ok(next)) = stream.next().await {
                        size = size.saturating_add(next.len());
                        if size > limit {
                            break;
                        }
                    }
                })
                .await;
                return Err(axum::Error::new(MESSAGE));
            }
            out.extend_from_slice(&chunk);
        }
        Ok(Bytes::from(out))
    }

    pub(crate) async fn decode(
        &self,
        headers: &mut http::HeaderMap,
        bytes: Bytes,
        limit: usize,
    ) -> Result<Bytes, DecompressError> {
        let plain = decompress_with_budget(headers, bytes, limit, |size| {
            self.receive(size, "decompress")
        })?;
        if !self.admit(plain.len(), "http_parse").await {
            return Err(DecompressError::Busy);
        }
        Ok(plain)
    }

    pub(crate) fn attach(self, bytes: Bytes) -> Bytes {
        struct Held {
            bytes: Bytes,
            _guard: LargeBody,
        }
        impl AsRef<[u8]> for Held {
            fn as_ref(&self) -> &[u8] {
                &self.bytes
            }
        }
        Bytes::from_owner(Held {
            bytes,
            _guard: self,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn pressure_has_hysteresis_and_leaves_small_request_capacity() {
        assert!(pressure(85, 100, false));
        assert!(pressure(80, 100, true));
        assert!(!pressure(80, 100, false));
        assert!(!pressure(75, 100, true));
        let pool = Pool::new(1024);
        assert!(pool.acquire(960, false));
        assert!(!pool.acquire(1, false));
        assert!(pool.acquire(64, true));
        assert!(!pool.acquire(1, true));
        assert_eq!(pool.used.load(Relaxed), 1024);
    }

    #[tokio::test]
    async fn ingress_is_separate_and_only_work_shrinks_at_commit() {
        let body = LargeBody::default();
        assert!(body.receive(3000, "ws_receive"));
        assert_eq!(*body.0.ingress.held.lock(), 6000);
        assert_eq!(*body.0.work.held.lock(), 0);
        assert!(body.admit(3000, "ws_parse").await);
        assert_eq!(*body.0.ingress.held.lock(), 0);
        let held = body.clone();
        drop(body);
        assert_eq!(*held.0.work.held.lock(), 3000 * FACTOR);
        assert!(held.admit(6000, "ws_replay").await);
        held.committed();
        assert_eq!(*held.0.work.held.lock(), 6000 * 4);
        let weak = Arc::downgrade(&held.0);
        drop(held);
        assert!(weak.upgrade().is_none());
    }

    #[tokio::test]
    async fn refused_chunked_body_drains_and_a_real_limit_returns_413() {
        use futures_util::stream;
        let count = Arc::new(AtomicUsize::new(0));
        let called = count.clone();
        let body = Body::from_stream(stream::iter((0..4).map(move |_| {
            called.fetch_add(1, Relaxed);
            Ok::<_, std::io::Error>(Bytes::from_static(b"xxx"))
        })));
        let refused = LargeBody::default();
        assert!(!refused.receive(usize::MAX, "test"));
        assert!(refused.read(body, 20).await.is_err());
        assert_eq!(count.load(Relaxed), 4);
        let response = LargeBody::response(WireProtocol::OpenAiResponses);
        assert_eq!(response.status(), 503);
        assert_eq!(response.headers()[http::header::RETRY_AFTER], "2");
        let over = LargeBody::default();
        let err = over.read(Body::from("1234"), 3).await.unwrap_err();
        assert!(crate::proxy::unified_http::is_body_length_limit_error(&err));
        assert!(!over.busy());
    }
}
