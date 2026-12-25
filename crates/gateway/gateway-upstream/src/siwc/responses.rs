use super::collaboration::Mapping;
use super::*;
use crate::{
    api_direct::ApiDirectBodyStream,
    codex_uds::{CodexBodyStream, CodexUpstreamResponse},
    codex_ws::CancelToken,
};
use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use gateway_platform::codex_oauth::CodexKernelEnvelope;
use gateway_store::VmRuntimeRecord;
use http::{HeaderMap, HeaderValue, StatusCode};
use parking_lot::Mutex;
use sha2::{Digest, Sha256};
use std::{collections::HashMap, sync::LazyLock, time::Instant};
use tokio_tungstenite::{
    WebSocketStream,
    tungstenite::{Message, protocol::Role},
};

type Socket = WebSocketStream<reqwest::Upgraded>;
type Binding = [u8; 32];

// Two Codex windows (including child threads) can legitimately share every
// outbound session field. None of those fields identifies the client socket.
pub struct WsConnection(Uuid);

impl Default for WsConnection {
    fn default() -> Self {
        Self(Uuid::new_v4())
    }
}

impl Drop for WsConnection {
    fn drop(&mut self) {
        // Dropping the sender also wakes the parked reader, closing the socket.
        IDLE.lock().remove(&PoolKey::Ws(self.0));
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum PoolKey {
    Http(Binding),
    Ws(Uuid),
}

impl PoolKey {
    fn new(connection: Option<&WsConnection>, binding: Binding) -> Self {
        connection.map_or(Self::Http(binding), |c| Self::Ws(c.0))
    }
}

struct Live {
    binding: Binding,
    socket: Option<tokio::sync::oneshot::Sender<tokio::sync::oneshot::Sender<Socket>>>,
    at: Instant,
    response_id: String,
    history: Prefix,
    mapping: Mapping,
}
// Keep reading while idle so upstream ping frames are answered and a dead
// connection cannot be mistaken for an available incremental parent.
fn park(
    mut ws: Socket,
    history: Prefix,
    id: &str,
    key: PoolKey,
    binding: Binding,
    mapping: Mapping,
) {
    let (socket, mut take) =
        tokio::sync::oneshot::channel::<tokio::sync::oneshot::Sender<Socket>>();
    let at = Instant::now();
    {
        let mut pool = IDLE.lock();
        if pool.len() >= 128 && !pool.contains_key(&key) {
            return;
        }
        pool.insert(
            key,
            Live {
                binding,
                socket: Some(socket),
                history,
                mapping,
                at,
                response_id: id.to_owned(),
            },
        );
    }
    tokio::spawn(async move {
        let mut ping = tokio::time::interval_at(
            tokio::time::Instant::now() + Duration::from_secs(30),
            Duration::from_secs(30),
        );
        loop {
            tokio::select! {
                reply=&mut take=>{
                    if let Ok(tx)=reply { let _=tx.send(ws); }
                    break;
                }
                _=ping.tick()=>{
                    if at.elapsed()>=Duration::from_secs(180) ||
                        !matches!(tokio::time::timeout(Duration::from_secs(3),ws.send(Message::Ping(Bytes::new()))).await,Ok(Ok(()))) {break;}
                }
                next=ws.next()=>{
                    if !matches!(next,Some(Ok(Message::Ping(_)|Message::Pong(_)))) {break;}
                }
            }
        }
        let mut pool = IDLE.lock();
        if pool.get(&key).is_some_and(|entry| entry.at == at) {
            pool.remove(&key);
        }
    });
}
static IDLE: LazyLock<Mutex<HashMap<PoolKey, Live>>> = LazyLock::new(Default::default);

fn take_live(key: PoolKey, binding: Binding, wanted: Option<&str>) -> Result<Option<Live>> {
    let mut pool = IDLE.lock();
    pool.retain(|_, c| c.at.elapsed() < Duration::from_secs(180));
    let matching = pool.get(&key).filter(|c| c.binding == binding);
    if let Some(id) = wanted
        && !matching.is_some_and(|c| c.response_id == id)
    {
        // A stale ID must not take the socket away from its real successor.
        return Err(previous_missing());
    }
    if matching.is_none() {
        return Ok(None);
    }
    Ok(pool.remove(&key))
}
#[derive(Default, Clone)]
struct Prefix {
    hash: Sha256,
    len: usize,
}
impl Prefix {
    fn push(&mut self, v: &Value) {
        self.hash.update(v.to_string());
        self.hash.update(b"\n");
        self.len += 1;
    }
    fn matches(&self, other: &Self) -> bool {
        self.len == other.len && self.hash.clone().finalize() == other.hash.clone().finalize()
    }
}
fn previous_missing() -> GatewayError {
    GatewayError::Blocked {
        http_status: 400,
        code: "previous_response_not_found".into(),
        message: "Cannot resume on this connection. Resend the full input history without previous_response_id.".into(),
    }
}
fn unknown() -> GatewayError {
    error(502, "siwc_response_outcome_unknown")
}
fn unsupported() -> GatewayError {
    error(400, "siwc_unsupported_request")
}
fn unsupported_tool(t: &Value) -> bool {
    matches!(
        t["type"].as_str(),
        Some(
            "image_generation"
                | "file_search"
                | "code_interpreter"
                | "computer"
                | "computer_use"
                | "computer_use_preview"
                | "mcp"
                | "tool_search"
                | "programmatic_tool_calling"
        )
    )
}

fn prepare(mut v: Value, session: Option<&str>) -> Result<Value> {
    let obj = v.as_object_mut().ok_or_else(unsupported)?;
    for k in [
        "background",
        "conversation",
        "generate",
        "max_output_tokens",
        "max_tool_calls",
        "metadata",
        "moderation",
        "multi_agent",
        "prompt",
        "prompt_cache_options",
        "prompt_cache_retention",
        "safety_identifier",
        "temperature",
        "top_logprobs",
        "top_p",
        "truncation",
        "user",
    ] {
        obj.remove(k);
    }
    let model = v["model"]
        .as_str()
        .ok_or_else(unsupported)?
        .rsplit('/')
        .next()
        .ok_or_else(unsupported)?;
    v["model"] = json!(model);
    v["stream"] = json!(true);
    v["store"] = json!(false);
    if !nonempty(&v["prompt_cache_key"])
        && let Some(s) = session
    {
        v["prompt_cache_key"] = json!(s)
    }
    if unsupported_tool(&v["tool_choice"])
        || [
            "/tools",
            "/tool_choice/tools",
            "/tool_choice/allowed_tools/tools",
        ]
        .into_iter()
        .filter_map(|path| v.pointer(path)?.as_array())
        .flatten()
        .any(unsupported_tool)
    {
        return Err(unsupported());
    }
    let mut flat = vec![];
    if let Some(tools) = v.get_mut("tools").and_then(Value::as_array_mut) {
        tools.retain(|t| {
            if matches!(t["type"].as_str(), Some("function" | "custom")) {
                flat.push(t.clone());
                false
            } else {
                true
            }
        });
    }
    if let Some(input) = v.get_mut("input").and_then(Value::as_array_mut) {
        for item in input.iter_mut() {
            if matches!(
                item["type"].as_str(),
                Some("input_audio" | "tool_search_call" | "tool_search_output")
            ) || item["tools"]
                .as_array()
                .is_some_and(|tools| tools.iter().any(unsupported_tool))
                || ["content", "output"]
                    .iter()
                    .filter_map(|k| item[*k].as_array())
                    .flatten()
                    .any(|c| c["type"] == "input_audio")
            {
                return Err(unsupported());
            }
            if item["type"] == "agent_message" {
                let mut parts = vec![];
                for c in item["content"].as_array().ok_or_else(unsupported)? {
                    let text = match c["type"].as_str() {
                        Some("input_text") => c["text"].as_str(),
                        Some("encrypted_content") => c["encrypted_content"].as_str(),
                        _ => None,
                    }
                    .ok_or_else(unsupported)?;
                    parts.push(json!({"type":"input_text","text":text}));
                }
                *item = json!({"type":"message","role":"user","content":parts});
            }
        }
        if !flat.is_empty() {
            input.insert(
                0,
                json!({"type":"additional_tools","role":"developer","tools":flat}),
            );
        }
    } else if !flat.is_empty() {
        return Err(unsupported());
    }
    Ok(v)
}

fn frame(v: &mut Value, live: Option<&Live>) -> Result<Prefix> {
    let previous = v["previous_response_id"].as_str().filter(|s| !s.is_empty());
    let mut prefix = if let Some(id) = previous {
        live.filter(|c| c.response_id == id)
            .ok_or_else(previous_missing)?
            .history
            .clone()
    } else {
        Prefix::default()
    };
    let mut omit = 0;
    for item in v["input"].as_array().into_iter().flatten() {
        prefix.push(item);
        if previous.is_none() && live.is_some_and(|c| prefix.matches(&c.history)) {
            omit = prefix.len;
        }
    }
    if omit > 0
        && let Some(c) = live
    {
        v["previous_response_id"] = json!(c.response_id);
        v["input"]
            .as_array_mut()
            .ok_or_else(unsupported)?
            .drain(..omit);
    }
    v.as_object_mut().ok_or_else(unsupported)?.remove("stream");
    v["type"] = json!("response.create");
    Ok(prefix)
}
fn request(
    client: &reqwest::Client,
    method: http::Method,
    r: &Value,
    body: &Value,
) -> Result<reqwest::RequestBuilder> {
    let mut req = client
        .request(method, format!("{RESOURCE}/responses"))
        .bearer_auth(r["access_token"].as_str().ok_or_else(reauth)?);
    if let Some(id) = body["prompt_cache_key"]
        .as_str()
        .filter(|s| !s.is_empty() && s.bytes().all(|c| c.is_ascii_graphic()))
    {
        req = req
            .header("session_id", id)
            .header("x-client-request-id", id);
    }
    Ok(req)
}
async fn connect(client: &reqwest::Client, record: &Value, body: &Value) -> Result<Socket> {
    use base64::engine::general_purpose::STANDARD;
    use ring::rand::{SecureRandom, SystemRandom};
    let mut bytes = [0u8; 16];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| network())?;
    let key = STANDARD.encode(bytes);
    let response = request(client, http::Method::GET, record, body)?
        .version(http::Version::HTTP_11)
        .header("connection", "Upgrade")
        .header("upgrade", "websocket")
        .header("sec-websocket-version", "13")
        .header("sec-websocket-key", &key)
        .header("openai-beta", "responses_websockets=2026-02-06")
        .send()
        .await
        .map_err(|_| network())?;
    if response.status() != StatusCode::SWITCHING_PROTOCOLS
        || response
            .headers()
            .get("sec-websocket-accept")
            .and_then(|v| v.to_str().ok())
            != Some(crate::codex_ws::compute_ws_accept(&key).as_str())
    {
        return Err(network());
    }
    let stream = response.upgrade().await.map_err(|_| network())?;
    Ok(Socket::from_raw_socket(stream, Role::Client, None).await)
}
fn http_body(res: reqwest::Response, idle: Duration, mapping: Mapping) -> CodexBodyStream {
    let translate = mapping.active() && res.status().is_success();
    let mut stream = ApiDirectBodyStream::from_reqwest_response(res, idle);
    if !translate {
        return CodexBodyStream::Http(stream);
    }
    let (tx, rx) = tokio::sync::mpsc::channel(8);
    tokio::spawn(async move {
        let mut buf = bytes::BytesMut::new();
        let mut scanned = 0;
        while let Some(chunk) = stream.next_chunk().await {
            let bytes = match chunk {
                Ok(b) => b,
                Err(e) => {
                    let _ = tx.send(Err(e)).await;
                    return;
                }
            };
            buf.extend_from_slice(&bytes);
            while let Some(n) = buf[scanned..].iter().position(|b| *b == b'\n') {
                let line = buf.split_to(scanned + n + 1).freeze();
                scanned = 0;
                let data = if let Some(mut event) = line
                    .strip_prefix(b"data:")
                    .and_then(|b| serde_json::from_slice::<Value>(b).ok())
                {
                    mapping.restore(&mut event);
                    Bytes::from(format!("data: {event}\n"))
                } else {
                    line
                };
                if tx.send(Ok(data)).await.is_err() {
                    return;
                }
            }
            scanned = buf.len();
            if scanned > 16 * 1024 * 1024 {
                return;
            }
        }
        if !buf.is_empty() {
            let _ = tx.send(Ok(buf.freeze())).await;
        }
    });
    CodexBodyStream::Channel(rx)
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn dispatch(
    slot: Slot,
    vm: &VmRuntimeRecord,
    env: &CodexKernelEnvelope,
    scope: &str,
    connection: Option<&std::sync::Arc<WsConnection>>,
    first: Duration,
    idle: Duration,
    cancel: CancelToken,
) -> Result<CodexUpstreamResponse> {
    if !vm.proxy_ready || !vm.schedulable || matches!(vm.status.as_str(), "disabled" | "stopped") {
        return Err(network());
    }
    let exit = gateway_store::bound_codex_egress(vm.proxy_id.as_deref(), vm.proxy_url.as_deref());
    let client = client(exit.as_deref())?;
    let record = slot.access(&client, true).await?;
    if record["enabled"] != true {
        return Err(error(409, "siwc_mode_changed"));
    }
    let mut body = prepare(
        serde_json::to_value(&env.body).map_err(|_| unsupported())?,
        env.session.session_id.as_deref(),
    )?;
    if let Some(id) = &env.session.previous_response_id
        && !id.is_empty()
    {
        body["previous_response_id"] = json!(id);
    }
    let model = body["model"].as_str().ok_or_else(unsupported)?;
    if let Some(rows) = record["models"].as_array() {
        let row = rows
            .iter()
            .find(|r| r["id"] == model)
            .ok_or_else(|| error(400, "siwc_model_unavailable"))?;
        if let Some(tier) = body["service_tier"]
            .as_str()
            .filter(|s| matches!(*s, "priority" | "ultrafast"))
            && (row["visible"] != true
                || row["catalog"]["supported_in_api"] != true
                || !row["catalog"]["service_tiers"].as_array().is_some_and(|a| {
                    a.iter()
                        .any(|t| t["id"] == tier || tier == "priority" && t["id"] == "fast")
                }))
        {
            return Err(error(400, "siwc_speed_unavailable"));
        }
    }
    let auth_key: [u8; 32] = Sha256::digest(
        json!([
            vm.vm_id.as_str(),
            exit,
            scope,
            record["revision"],
            record["owner"],
            record["access_token"],
            model,
            body["stream_id"],
            body["prompt_cache_key"],
            env.session.session_id
        ])
        .to_string(),
    )
    .into();
    let key = PoolKey::new(connection.map(AsRef::as_ref), auth_key);
    let wanted = body["previous_response_id"]
        .as_str()
        .filter(|id| !id.is_empty());
    let mut live = take_live(key, auth_key, wanted)?;
    let cached = if let Some(mut parent) = live.take() {
        let (reply, rx) = tokio::sync::oneshot::channel();
        if parent.socket.take().is_some_and(|s| s.send(reply).is_ok()) {
            live = Some(parent);
            tokio::time::timeout(Duration::from_secs(4), rx)
                .await
                .ok()
                .and_then(|r| r.ok())
        } else {
            None
        }
    } else {
        None
    };
    if cached.is_none() {
        live = None;
    }
    let has_parent = nonempty(&body["previous_response_id"]);
    if has_parent && live.is_none() {
        return Err(previous_missing());
    }
    let first = if first.is_zero() {
        Duration::from_secs(60)
    } else {
        first
    };
    let idle = if idle.is_zero() {
        Duration::from_secs(300)
    } else {
        idle
    };
    let socket = if live.is_some() {
        None
    } else {
        tokio::time::timeout(
            first.min(Duration::from_secs(8)),
            connect(&client, &record, &body),
        )
        .await
        .ok()
        .and_then(|r| r.ok())
    };
    let latest = slot.record()?.ok_or_else(reauth)?;
    slot.ensure_owner(&latest)?;
    if latest["enabled"] != true
        || latest["revision"] != record["revision"]
        || latest["access_token"] != record["access_token"]
        || !valid(&latest)
    {
        return Err(reauth());
    }
    if cancel.is_cancelled() {
        return Err(error(499, "request_cancelled"));
    }
    let mapping = Mapping::from_request(
        &mut body,
        live.as_ref().filter(|_| has_parent).map(|p| &p.mapping),
    );
    if live.is_none() && socket.is_none() {
        // Only a failed upgrade can fall back. Never repeat a submitted turn.
        let req = request(&client, http::Method::POST, &record, &body)?
            .header("accept", "text/event-stream")
            .json(&body);
        let res = tokio::time::timeout(first, req.send())
            .await
            .map_err(|_| unknown())?
            .map_err(|_| unknown())?;
        let status = res.status();
        if status == 401 {
            let _ = slot.update(&record, &json!({"access_rejected":true}));
        }
        let mut headers = res.headers().clone();
        headers.insert("x-codex-transport", HeaderValue::from_static("http-siwc"));
        return Ok(CodexUpstreamResponse {
            status,
            headers,
            body: http_body(res, idle, mapping),
        });
    }
    let mut history = frame(&mut body, live.as_ref())?;
    let mut ws = cached.or(socket).ok_or_else(network)?;
    let wire = Message::text(body.to_string());
    drop(body);
    tokio::time::timeout(first, ws.send(wire))
        .await
        .map_err(|_| unknown())?
        .map_err(|_| unknown())?;
    let (tx, rx) = tokio::sync::mpsc::channel(8);
    // Keep ownership through park(), including a late completion racing
    // downstream disconnect. The idle reader itself must not hold this guard.
    let connection = connection.cloned();
    tokio::spawn(async move {
        let _connection = connection;
        let mut timeout = first;
        let mut last_event = Instant::now();
        loop {
            let item = tokio::select! {
                _=tx.closed()=>return,
                _=cancel.cancelled()=>{let _=tokio::time::timeout(Duration::from_secs(1),ws.send(Message::text(r#"{"type":"response.cancel"}"#))).await;return},
                next=tokio::time::timeout(timeout,ws.next())=>next,
            };
            let text = match item {
                Ok(Some(Ok(Message::Text(t)))) => t,
                Ok(Some(Ok(Message::Ping(_) | Message::Pong(_)))) => {
                    let budget = idle.saturating_mul(2).saturating_sub(last_event.elapsed());
                    if budget.is_zero() {
                        break;
                    }
                    timeout = idle.min(budget);
                    continue;
                }
                _ => break,
            };
            let Ok(mut event) = serde_json::from_str::<Value>(&text) else {
                break;
            };
            if event["type"] == "response.completed" {
                for item in event["response"]["output"].as_array().into_iter().flatten() {
                    history.push(item)
                }
            }
            mapping.restore(&mut event);
            let kind = event["type"].as_str().unwrap_or_default();
            if !kind
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
                || kind.is_empty()
            {
                break;
            }
            let sse = Bytes::from(format!("event: {kind}\ndata: {}\n\n", event));
            if kind == "response.completed" {
                let Some(id) = event["response"]["id"].as_str().filter(|s| !s.is_empty()) else {
                    let _ = tx.send(Ok(sse)).await;
                    return;
                };
                park(ws, history, id, key, auth_key, mapping);
                let _ = tx.send(Ok(sse)).await;
                return;
            }
            if tx.send(Ok(sse)).await.is_err()
                || matches!(kind, "response.incomplete" | "response.failed" | "error")
            {
                return;
            }
            timeout = idle;
            last_event = Instant::now();
        }
        let _=tx.send(Ok(Bytes::from_static(b"event: response.failed\ndata: {\"type\":\"response.failed\",\"response\":{\"status\":\"failed\",\"error\":{\"code\":\"siwc_response_outcome_unknown\",\"message\":\"The upstream stream ended before a final response.\"}}}\n\n"))).await;
    });
    let mut headers = HeaderMap::new();
    headers.insert(
        "content-type",
        HeaderValue::from_static("text/event-stream"),
    );
    headers.insert("x-codex-transport", HeaderValue::from_static("ws-siwc"));
    Ok(CodexUpstreamResponse {
        status: StatusCode::OK,
        headers,
        body: CodexBodyStream::Channel(rx),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn remember(
        key: PoolKey,
        binding: Binding,
        id: &str,
    ) -> tokio::sync::oneshot::Receiver<tokio::sync::oneshot::Sender<Socket>> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        IDLE.lock().insert(
            key,
            Live {
                binding,
                socket: Some(tx),
                at: Instant::now(),
                response_id: id.into(),
                history: Prefix::default(),
                mapping: Mapping::default(),
            },
        );
        rx
    }

    #[test]
    fn same_binding_clients_keep_independent_parents() {
        let binding = [1; 32];
        let first = WsConnection::default();
        let second = WsConnection::default();
        let a = PoolKey::new(Some(&first), binding);
        let b = PoolKey::new(Some(&second), binding);
        let http = PoolKey::new(None, binding);
        let _a = remember(a, binding, "resp_a");
        let _b = remember(b, binding, "resp_b");
        let _http = remember(http, binding, "resp_http");
        for (key, identity, id) in [
            (a, binding, "resp_b"),
            (b, binding, "resp_a"),
            (a, [2; 32], "resp_a"),
            (http, binding, "resp_a"),
        ] {
            assert!(matches!(take_live(key, identity, Some(id)),
                Err(GatewayError::Blocked {http_status: 400, code, ..}) if code == "previous_response_not_found"));
        }
        assert!(take_live(a, [2; 32], None).unwrap().is_none());
        for (key, id) in [(b, "resp_b"), (a, "resp_a"), (http, "resp_http")] {
            let parent = take_live(key, binding, Some(id)).unwrap().unwrap();
            let mut delta = json!({"previous_response_id":id, "input":[{"type":"message"}]});
            assert_eq!(frame(&mut delta, Some(&parent)).unwrap().len, 1);
            assert!(take_live(key, binding, Some(id)).is_err());
        }
    }

    #[test]
    fn disconnect_releases_even_a_late_completion() {
        let connection = std::sync::Arc::new(WsConnection::default());
        let writer = connection.clone();
        let binding = [3; 32];
        let key = PoolKey::new(Some(&connection), binding);
        drop(connection);
        let mut reader = remember(key, binding, "resp_late");
        drop(writer);
        assert!(matches!(
            reader.try_recv(),
            Err(tokio::sync::oneshot::error::TryRecvError::Closed)
        ));
        assert!(take_live(key, binding, None).unwrap().is_none());
    }
}
