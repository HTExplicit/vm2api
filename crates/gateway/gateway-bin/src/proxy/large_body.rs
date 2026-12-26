//! One shared permit for large inference bodies, before parsing or replay.
//! Never wait behind a stream while holding a large request in memory.
use crate::decompress::{DecompressError, decompress_request_body_if_encoded};
use axum::body::Body;
use axum::response::Response;
use bytes::Bytes;
use gateway_ir::WireProtocol;
use std::sync::{Arc, OnceLock};
use tokio::sync::{Semaphore, SemaphorePermit};

const THRESHOLD: usize = 64 * 1024 * 1024;
static SLOT: Semaphore = Semaphore::const_new(1);
pub(super) const BUSY: &str = "large_request_busy";
pub(super) const MESSAGE: &str = "Another large request is in progress. Retry later.";

#[derive(Default, Clone)]
pub(crate) struct LargeBody(Arc<OnceLock<Option<SemaphorePermit<'static>>>>);

impl LargeBody {
    // All clones refer to one request, including the streaming task.
    pub(super) fn admit(&self, bytes: usize) -> bool {
        bytes <= THRESHOLD || self.0.get_or_init(|| SLOT.try_acquire().ok()).is_some()
    }

    pub(crate) fn busy(&self) -> bool {
        matches!(self.0.get(), Some(None))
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
        if limit <= THRESHOLD {
            return axum::body::to_bytes(body, limit).await;
        }
        use futures_util::StreamExt;
        let guard = self.clone();
        let mut size = 0usize;
        let stream = body.into_data_stream().map(move |chunk| {
            let chunk = chunk?;
            size = size.saturating_add(chunk.len());
            if size <= limit && !guard.admit(size) {
                return Err(axum::Error::new(MESSAGE));
            }
            Ok(chunk)
        });
        axum::body::to_bytes(Body::from_stream(stream), limit).await
    }

    pub(crate) fn decode(
        &self,
        headers: &mut http::HeaderMap,
        bytes: Bytes,
        limit: usize,
    ) -> Result<Bytes, DecompressError> {
        if limit > THRESHOLD
            && self.0.get().is_none()
            && headers.contains_key(http::header::CONTENT_ENCODING)
        {
            // A compressed request can cross the threshold even if the wire
            // body was tiny. Decode beyond it only after acquiring the slot.
            match decompress_request_body_if_encoded(headers, bytes.clone(), THRESHOLD) {
                Err(DecompressError::PayloadTooLarge(_)) if self.admit(limit) => {}
                result => return result,
            }
        }
        decompress_request_body_if_encoded(headers, bytes, limit)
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
        if self.0.get().is_none() {
            return bytes;
        }
        Bytes::from_owner(Held {
            bytes,
            _guard: self,
        })
    }
}

#[test]
fn large_request_permit_is_shared_until_the_final_owner_drops() {
    let first = LargeBody::default();
    assert!(first.admit(THRESHOLD + 1));
    let owned = first.attach(Bytes::from_static(b"body"));
    let busy = LargeBody::default();
    assert!(busy.admit(THRESHOLD));
    assert!(!busy.admit(THRESHOLD + 1));
    assert!(busy.busy());
    let response = LargeBody::response(WireProtocol::OpenAiResponses);
    assert_eq!(response.status(), 503);
    assert_eq!(response.headers()["retry-after"], "2");
    drop(owned);
    assert!(LargeBody::default().admit(256 * 1024 * 1024));
}
