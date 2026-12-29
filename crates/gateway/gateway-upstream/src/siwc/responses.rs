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

// Request-local intent must not leak to a queued turn or an in-flight
// completion on the same connection. Never trust a client-supplied header.
pub(crate) struct WsTurn {
    pub(crate) connection: std::sync::Arc<WsConnection>,
    pub(crate) local_compaction: bool,
}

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

impl Live {
    fn matches_id(&self, id: &str) -> bool {
        use gateway_proto::wire::openai_responses::responses_wire_id;
        !id.trim().is_empty() && responses_wire_id(&self.response_id) == responses_wire_id(id)
    }
}

fn idle_control(text: &str) -> bool {
    if text.len() > 64 * 1024 {
        return false;
    }
    let Ok(event) = serde_json::from_str::<Value>(text) else {
        return false;
    };
    is_control(&event)
}

fn is_control(event: &Value) -> bool {
    event["type"].as_str().is_some_and(|kind| {
        matches!(kind, "ping" | "keepalive" | "response.keepalive")
            || crate::codex_rate_limits::CODEX_RATE_LIMIT_FRAME_TYPES.contains(&kind)
    })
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
                    match next {
                        Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
                        Some(Ok(Message::Text(text))) if idle_control(&text) => {}
                        _ => break,
                    }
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
        && matching.is_none_or(|c| !c.matches_id(id))
    {
        let reason = match pool.get(&key) {
            None => "no_socket",
            Some(c) if c.binding != binding => "binding_changed",
            Some(_) => "different_parent",
        };
        tracing::warn!(
            stage = "checkout",
            parent_match = false,
            reason,
            "SIWC continuation unavailable"
        );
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
    uncertain: bool,
    len: usize,
}
// Normalize only the two lossless forms emitted by our Responses
// renderer. It assigns a local assistant ID, which inline_history strips
// before sending. References disable omission below. Phases, annotations,
// tools and unknown fields still require exact JSON. Recovery keeps the originals.
fn plain_message(v: &Value) -> Option<(&str, &str)> {
    let role = v["role"].as_str()?;
    if v["type"] != "message"
        || !matches!(role, "user" | "assistant")
        || !v.as_object()?.keys().all(|k| {
            matches!(k.as_str(), "role" | "type" | "content")
                || (k == "status" && role == "assistant" && v[k] == "completed")
                || (k == "id" && role == "assistant" && v[k].is_string())
        })
    {
        return None;
    }
    let text = match &v["content"] {
        Value::String(s) if role == "user" => s.as_str(),
        Value::Array(parts) if parts.len() == 1 => {
            let part = &parts[0];
            let kind = if role == "user" {
                "input_text"
            } else {
                "output_text"
            };
            if part["type"] != kind
                || !part.as_object()?.keys().all(|k| {
                    matches!(k.as_str(), "type" | "text")
                        || (k == "annotations"
                            && role == "assistant"
                            && part[k].as_array().is_some_and(Vec::is_empty))
                })
            {
                return None;
            }
            part["text"].as_str()?
        }
        _ => return None,
    };
    Some((role, text))
}
impl Prefix {
    fn push(&mut self, v: &Value) {
        // Preserve the exact compact JSON representation without allocating
        // a second copy of each base64 image or tool result.
        if let Some((role, text)) = plain_message(v) {
            // A NUL cannot begin a serialized JSON value.
            self.hash.update([0]);
            self.hash.update(role.as_bytes());
            self.hash.update((text.len() as u64).to_be_bytes());
            self.hash.update(text.as_bytes());
        } else if serde_json::to_writer(&mut self.hash, v).is_err() {
            self.uncertain = true;
        }
        self.hash.update(b"\n");
        self.len += 1;
    }
    fn matches(&self, other: &Self) -> bool {
        !self.uncertain
            && !other.uncertain
            && self.len == other.len
            && self.hash.clone().finalize() == other.hash.clone().finalize()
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
    crate::codex_persistent::fold_siwc(&mut v);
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
                || item["content"]
                    .as_array()
                    .is_some_and(|parts| parts.iter().any(|c| c["type"] == "input_audio"))
            {
                return Err(unsupported());
            }
            // Codex replays tool results on later turns. An audio preview that
            // SIWC cannot hear must not invalidate the call or the rest of the history.
            let tool_result = matches!(
                item["type"].as_str(),
                Some("function_call_output" | "custom_tool_call_output")
            );
            if let Some(parts) = item.get_mut("output").and_then(Value::as_array_mut) {
                for part in parts
                    .iter_mut()
                    .filter(|part| part["type"] == "input_audio")
                {
                    if !tool_result {
                        return Err(unsupported());
                    }
                    *part = json!({"type":"input_text","text":"[Tool audio omitted. SIWC does not support audio input.]"});
                }
            }
            if item["type"] == "agent_message" {
                // Accept the same direct text forms as the Responses input parser.
                if let Some(text) = item
                    .get("content")
                    .or_else(|| item.get("text"))
                    .or_else(|| item.get("message"))
                    .and_then(Value::as_str)
                {
                    *item = json!({"type":"message","role":"user","content":[{"type":"input_text","text":text}]});
                    continue;
                }
                let mut parts = vec![];
                for c in item["content"].as_array().ok_or_else(unsupported)? {
                    let text = match c["type"].as_str() {
                        Some("input_text") => c["text"].as_str(),
                        // SIWC accepts ordinary messages, but cannot consume protected
                        // agent parts. Keep the envelope and the position of each gap.
                        Some("encrypted_content") => {
                            Some("[Protected agent message unavailable on SIWC.]")
                        }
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

fn checkpoint(item: &Value) -> bool {
    item["type"]
        .as_str()
        .is_some_and(gateway_proto::wire::openai_responses::is_compaction_block_type)
        && nonempty(&item["encrypted_content"])
}

// A checkpoint consumes earlier triggers. Only a final trigger requests another
// compaction. Preserve tool calls needed by results after a checkpoint.
fn normalize_compaction(items: &mut Vec<Value>) {
    let last = items.len().saturating_sub(1);
    // A standalone compact response can retain user messages ahead of the
    // encrypted summary. Only cut an obsolete prefix when it includes a trigger
    // or an earlier checkpoint. The connection cache handles the delta case.
    let boundary = items.iter().rposition(checkpoint).filter(|idx| {
        items[..*idx]
            .iter()
            .any(|i| checkpoint(i) || i["type"] == "compaction_trigger")
    });
    if boundary.is_none() && !items.iter().any(|i| i["type"] == "compaction_trigger") {
        return;
    }
    let results: std::collections::HashSet<_> = boundary
        .into_iter()
        .flat_map(|idx| &items[idx + 1..])
        .filter(|item| {
            matches!(
                item["type"].as_str(),
                Some("function_call_output" | "custom_tool_call_output")
            )
        })
        .filter_map(|item| {
            Some((
                item["type"] == "custom_tool_call_output",
                item["call_id"].as_str()?.to_owned(),
            ))
        })
        .collect();
    let mut index = 0;
    items.retain(|item| {
        let i = index;
        index += 1;
        if item["type"] == "compaction_trigger" {
            return i == last;
        }
        if boundary.is_none_or(|b| i >= b) {
            return true;
        }
        matches!(
            item["type"].as_str(),
            Some("additional_tools" | "configuration_update")
        ) || (matches!(
            item["type"].as_str(),
            Some("function_call" | "custom_tool_call")
        ) && item["call_id"].as_str().is_some_and(|id| {
            results.contains(&(item["type"] == "custom_tool_call", id.to_owned()))
        }))
    });
}

// A store:false request can carry complete inline output. Avoid asking the
// service to look up IDs for those items, but leave references and call IDs intact.
fn inline_history(body: &mut Value) {
    let Some(items) = body.get_mut("input").and_then(Value::as_array_mut) else {
        return;
    };
    let references: std::collections::HashSet<String> = items
        .iter()
        .filter(|item| item["type"] == "item_reference" || item.get("type").is_none())
        .filter_map(|item| item["id"].as_str().map(str::to_owned))
        .collect();
    for item in items {
        if item["id"].as_str().is_none_or(|id| references.contains(id)) {
            continue;
        }
        let complete = match item["type"].as_str() {
            Some("reasoning" | "compaction" | "compaction_summary" | "compactionSummary") => {
                nonempty(&item["encrypted_content"])
            }
            Some("message") => {
                matches!(
                    item["role"].as_str(),
                    Some("assistant" | "user" | "system" | "developer")
                ) && (nonempty(&item["content"])
                    || item["content"]
                        .as_array()
                        .is_some_and(|parts| !parts.is_empty()))
            }
            Some("function_call" | "custom_tool_call") => {
                nonempty(&item["call_id"])
                    && nonempty(&item["name"])
                    && (item["arguments"].is_string() || item["input"].is_string())
            }
            Some("function_call_output" | "custom_tool_call_output") => {
                nonempty(&item["call_id"])
                    && (item["output"].is_string() || item["output"].is_array())
            }
            _ => false,
        };
        if complete && let Some(obj) = item.as_object_mut() {
            obj.remove("id");
        }
    }
}

fn frame(
    v: &mut Value,
    live: Option<&Live>,
    turn: Option<&WsTurn>,
) -> Result<(Prefix, Option<Vec<Value>>)> {
    // Even an exact prefix match cannot anchor a new window to the old one.
    // Keep the checked-out socket and start its history hash from scratch.
    let live = live.filter(|_| !turn.is_some_and(|t| t.local_compaction));
    let previous = v["previous_response_id"].as_str().filter(|s| !s.is_empty());
    let incremental = previous.is_some();
    let mut prefix = if let Some(id) = previous {
        let parent = live
            .filter(|c| c.matches_id(id))
            .ok_or_else(previous_missing)?;
        v["previous_response_id"] = json!(parent.response_id);
        parent.history.clone()
    } else {
        Prefix::default()
    };
    let mut omit = 0;
    for item in v["input"].as_array().into_iter().flatten() {
        // If any item can refer to an ID, keep the full input on the wire.
        // Never elide the referenced message, even when the reference is
        // in the suffix and the apparent prefix already matched.
        if item["type"] == "item_reference"
            || item.get("type").is_none() && item.get("id").is_some()
        {
            prefix.uncertain = true;
            omit = 0;
        }
        prefix.push(item);
        if !incremental && live.is_some_and(|c| prefix.matches(&c.history)) {
            omit = prefix.len;
        }
    }
    let mut omitted = None;
    if omit > 0
        && let Some(c) = live
        && v["input"].as_array().is_some_and(|items| {
            items.len() > omit
                && !items[omit..].iter().any(|item| {
                    matches!(
                        item["type"].as_str(),
                        Some(
                            "compaction_trigger"
                                | "compaction"
                                | "compaction_summary"
                                | "compactionSummary"
                        )
                    )
                })
        })
    {
        v["previous_response_id"] = json!(c.response_id);
        omitted = Some(
            v["input"]
                .as_array_mut()
                .ok_or_else(unsupported)?
                .drain(..omit)
                .collect(),
        );
    }
    inline_history(v);
    v.as_object_mut().ok_or_else(unsupported)?.remove("stream");
    v["type"] = json!("response.create");
    Ok((prefix, omitted))
}

// Only an explicit rejection of a gateway-created incremental frame can
// authorize a single full send. The first business event consumes the option.
fn rejection_error(event: &Value) -> Option<&Value> {
    if event.get("status").is_some_and(|s| s != 400) {
        return None;
    }
    match event["type"].as_str()? {
        "error" => Some(&event["error"]),
        "response.failed" => {
            let response = &event["response"];
            if !response["usage"].is_null()
                || !response["output"].is_null()
                    && !response["output"].as_array().is_some_and(Vec::is_empty)
            {
                return None;
            }
            Some(&response["error"])
        }
        _ => None,
    }
}

fn rejected_parent(event: &Value) -> bool {
    let Some(error) = rejection_error(event) else {
        return false;
    };
    (error["type"] == "invalid_request_error"
        || (event["type"] == "response.failed" && error["type"].is_null()))
        && (matches!(
            error["code"].as_str(),
            Some("previous_response_not_found" | "unsupported_persisted_item_context")
        ) || (error["code"] == "validation_error" && error["param"] == "previous_response_id"))
}

fn missing_call(event: &Value) -> Option<&str> {
    let error = rejection_error(event)?;
    if error["code"] != "validation_error" {
        return None;
    }
    let id = error["message"]
        .as_str()?
        .strip_prefix("No tool output found for function call ")?
        .trim_end_matches('.');
    (!id.is_empty()
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b)))
    .then_some(id)
}

fn recover_rejected(event: &Value, recovery: &mut Option<(Value, Vec<Value>)>) -> Option<Value> {
    if is_control(event) {
        return None;
    }
    let (sent, prefix) = recovery.take()?;
    let missing = missing_call(event);
    if !rejected_parent(event) && missing.is_none() {
        return None;
    }
    if let Some(id) = missing {
        // Only a call omitted by the gateway and a real result in this
        // delta can justify replaying a rejected tool continuation.
        if !prefix
            .iter()
            .any(|i| i["type"] == "function_call" && i["call_id"] == id)
            || !sent["input"]
                .as_array()?
                .iter()
                .any(|i| i["type"] == "function_call_output" && i["call_id"] == id)
        {
            return None;
        }
    }
    restore_full(sent, prefix)
}

fn restore_full(mut body: Value, mut prefix: Vec<Value>) -> Option<Value> {
    body.as_object_mut()?.remove("previous_response_id");
    prefix.append(body["input"].as_array_mut()?);
    if prefix.iter().any(|item| {
        item["type"] == "item_reference"
            || (item["type"] == "reasoning" && !nonempty(&item["encrypted_content"]))
            || (item.get("type").is_none() && item.get("id").is_some())
    }) {
        return None;
    }
    normalize_compaction(&mut prefix);
    let mut calls = std::collections::HashSet::new();
    let mut seen = std::collections::HashSet::new();
    for item in &prefix {
        match item["type"].as_str() {
            Some("function_call" | "custom_tool_call") => {
                let custom = item["type"] == "custom_tool_call";
                if !nonempty(&item["name"])
                    || !item[if custom { "input" } else { "arguments" }].is_string()
                    || !nonempty(&item["call_id"])
                    || !seen.insert(item["call_id"].as_str()?)
                    || !calls.insert((custom, item["call_id"].as_str()?))
                {
                    return None;
                }
            }
            Some("function_call_output" | "custom_tool_call_output") => {
                if !calls.remove(&(
                    item["type"] == "custom_tool_call_output",
                    item["call_id"].as_str()?,
                )) || !(item["output"].is_string() || item["output"].is_array())
                {
                    return None;
                }
            }
            _ => {}
        }
    }
    if !calls.is_empty() {
        return None;
    }
    body["input"] = Value::Array(prefix);
    inline_history(&mut body);
    Some(body)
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
enum Handshake {
    Upgraded(Box<Socket>),
    Rejected(reqwest::Response),
}
async fn connect(client: &reqwest::Client, record: &Value, body: &Value) -> Result<Handshake> {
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
    // A definitive provider rejection is already an answer. Do not lose
    // Retry-After or send a second POST on the same limited credential.
    if matches!(response.status().as_u16(), 401 | 403 | 429 | 503 | 529) {
        return Ok(Handshake::Rejected(response));
    }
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
    Ok(Handshake::Upgraded(Box::new(
        Socket::from_raw_socket(stream, Role::Client, None).await,
    )))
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

const CHUNK: usize = 32 * 1024;

/// A single UTF-8 message. Continuations may cut through a codepoint. The
/// client codec masks each frame and its retained send buffer stays bounded.
async fn send_create<S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin>(
    socket: &mut WebSocketStream<S>,
    wire: Bytes,
) -> std::result::Result<(), tokio_tungstenite::tungstenite::Error> {
    use tokio_tungstenite::tungstenite::protocol::frame::{
        Frame,
        coding::{Data, OpCode},
    };
    for start in (0..wire.len()).step_by(CHUNK) {
        let end = (start + CHUNK).min(wire.len());
        let op = if start == 0 {
            Data::Text
        } else {
            Data::Continue
        };
        socket
            .feed(Message::Frame(Frame::message(
                wire.slice(start..end),
                OpCode::Data(op),
                end == wire.len(),
            )))
            .await?;
    }
    socket.flush().await
}

// Do not format the underlying error: it can contain a peer-supplied
// reason, request bytes or a private connection URL.
fn transport_reason(err: &tokio_tungstenite::tungstenite::Error) -> &'static str {
    use std::io::ErrorKind;
    use tokio_tungstenite::tungstenite::{Error, error::ProtocolError};
    match err {
        Error::Io(err) => match err.kind() {
            ErrorKind::UnexpectedEof => "eof",
            ErrorKind::ConnectionReset => "connection_reset",
            ErrorKind::ConnectionAborted => "connection_aborted",
            ErrorKind::BrokenPipe => "broken_pipe",
            ErrorKind::TimedOut => "io_timeout",
            _ => "io",
        },
        Error::Protocol(ProtocolError::ResetWithoutClosingHandshake) => "no_close_handshake",
        Error::Protocol(_) => "protocol",
        Error::Utf8(_) => "invalid_utf8",
        Error::ConnectionClosed | Error::AlreadyClosed => "closed",
        Error::Capacity(_) => "capacity",
        Error::Tls(_) => "tls",
        _ => "transport",
    }
}

#[derive(Clone, Debug, Default)]
pub(crate) struct TurnDiagnostics(std::sync::Arc<std::sync::OnceLock<Value>>);

impl TurnDiagnostics {
    pub(crate) fn detail(&self) -> Option<&Value> {
        self.0.get()
    }
    pub(crate) fn record(
        &self,
        stage: &'static str,
        reason: &'static str,
        started: Instant,
        event_seen: bool,
        close: Option<u16>,
    ) -> GatewayError {
        let _ = self.0.set(json!({"stage":stage,"reason":reason,"elapsed_ms":started.elapsed().as_millis() as u64,"business_event":event_seen,"close_code":close}));
        unknown()
    }
}

// Hash completed output items in their original wire form, before tool aliases
// are restored. An out-of-order or ambiguous history cannot authorize omission.
struct OutputHistory {
    streamed: Prefix,
    count: usize,
    ordered: bool,
}
impl OutputHistory {
    fn new(base: &Prefix) -> Self {
        Self {
            streamed: base.clone(),
            count: 0,
            ordered: true,
        }
    }
    fn observe(&mut self, event: &Value) {
        if let Some(item) = event.get("item").filter(|item| item.is_object()) {
            self.ordered &= event["output_index"]
                .as_u64()
                .is_none_or(|i| i == self.count as u64);
            self.count += 1;
            self.streamed.push(item);
        } else {
            self.ordered = false;
        }
    }
    fn finish(self, mut base: Prefix, event: &Value) -> Prefix {
        let items = event["response"]["output"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        if items.len() >= self.count && !items.is_empty() {
            for item in items {
                base.push(item)
            }
            base
        } else {
            let mut result = self.streamed;
            result.uncertain |= !self.ordered;
            result
        }
    }
}

fn normalize_terminal(event: &mut Value) {
    if !matches!(
        event["type"].as_str(),
        Some("response.done" | "response.completed")
    ) {
        return;
    }
    let response = &event["response"];
    let kind = if response["status"] == "failed" || !response["error"].is_null() {
        "response.failed"
    } else if matches!(
        response["status"].as_str(),
        Some("incomplete" | "cancelled" | "canceled")
    ) || !response["incomplete_details"].is_null()
    {
        "response.incomplete"
    } else {
        "response.completed"
    };
    if event["type"] != kind {
        event["type"] = json!(kind);
    }
}

fn prepare_for_grant(
    env: &mut CodexKernelEnvelope,
    retain_body: bool,
    record: &Value,
    expected: Option<&crate::codex_uds::PersistentProfile>,
    forced_tier: Option<&mut crate::unified::key_speed::Tier>,
) -> Result<Value> {
    // Resolve the key preference against the same grant used to send
    // this turn, after any renewal. Explicit client tiers still use the
    // normal model and entitlement checks below.
    if let Some(tier) = forced_tier {
        let model = env.body.model.rsplit('/').next().unwrap_or_default();
        let row = Slot::catalog_model(record, model, true).and_then(std::result::Result::ok);
        tier.apply_to(env, row.as_ref());
    }
    let mut body = prepare(
        match env.body.raw_passthrough.as_mut().filter(|_| !retain_body) {
            Some(raw) => Value::Object(std::mem::take(raw)),
            None => serde_json::to_value(&env.body).map_err(|_| unsupported())?,
        },
        env.session.session_id.as_deref(),
    )?;
    if let Some(id) = &env.session.previous_response_id
        && !id.is_empty()
    {
        body["previous_response_id"] = json!(id);
    }
    if !nonempty(&body["previous_response_id"])
        && let Some(items) = body.get_mut("input").and_then(Value::as_array_mut)
    {
        normalize_compaction(items);
    }
    let model = body["model"].as_str().ok_or_else(unsupported)?;
    if let Some(expected) = expected
        && !record["models"].as_array().is_some_and(|rows| {
            rows.iter()
                .any(|r| crate::codex_uds::profile(r, model).as_ref() == Some(expected))
        })
    {
        return Err(error(503, "persistent_catalog_unavailable"));
    }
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
    Ok(body)
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn dispatch(
    slot: Slot,
    vm: &VmRuntimeRecord,
    env: &mut CodexKernelEnvelope,
    scope: &str,
    turn: Option<&WsTurn>,
    expected: Option<&crate::codex_uds::PersistentProfile>,
    forced_tier: Option<&mut crate::unified::key_speed::Tier>,
    first: Duration,
    idle: Duration,
    cancel: CancelToken,
    retain_body: bool,
    diagnostics: TurnDiagnostics,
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
    let mut body = prepare_for_grant(env, retain_body, &record, expected, forced_tier)?;
    let model = body["model"].as_str().ok_or_else(unsupported)?;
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
    let connection = turn.map(|t| &t.connection);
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
        tracing::warn!(
            stage = "checkout",
            parent_match = true,
            reason = "socket_closed",
            "SIWC continuation unavailable"
        );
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
    let socket = match socket {
        Some(Handshake::Upgraded(ws)) => Some(*ws),
        Some(Handshake::Rejected(response)) => {
            let status = response.status();
            if status == 401 {
                let _ = slot.update(&record, &json!({"access_rejected":true}));
            }
            let mut headers = response.headers().clone();
            headers.insert("x-codex-transport", HeaderValue::from_static("ws-siwc"));
            return Ok(CodexUpstreamResponse {
                status,
                headers,
                body: http_body(response, idle, mapping),
            });
        }
        None => None,
    };
    let started = Instant::now();
    if live.is_none() && socket.is_none() {
        // Only a failed upgrade can fall back. Never repeat a submitted turn.
        inline_history(&mut body);
        let req = request(&client, http::Method::POST, &record, &body)?
            .header("accept", "text/event-stream")
            .json(&body);
        let res = tokio::time::timeout(first, req.send())
            .await
            .map_err(|_| diagnostics.record("http_send", "timeout", started, false, None))?
            .map_err(|_| diagnostics.record("http_send", "transport", started, false, None))?;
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
    let (history, omitted) = frame(&mut body, live.as_ref(), turn)?;
    let mode = if omitted.is_some() {
        "verified_prefix"
    } else if has_parent {
        "live"
    } else {
        "full"
    };
    tracing::debug!(
        stage = "send",
        mode,
        parent_match = live.is_some(),
        "SIWC dispatch"
    );
    let mut ws = cached.or(socket).ok_or_else(network)?;
    let wire = Bytes::from(serde_json::to_vec(&body).map_err(|_| unsupported())?);
    let mut recovery = omitted.map(|prefix| (body, prefix));
    tokio::select! {
        _=cancel.cancelled()=>return Err(error(499,"request_cancelled")),
        written=tokio::time::timeout(first, send_create(&mut ws,wire))=>written
            .map_err(|_| diagnostics.record("send","timeout",started,false,None))?
            .map_err(|e| diagnostics.record("send",transport_reason(&e),started,false,None))?,
    }
    let (tx, rx) = tokio::sync::mpsc::channel(8);
    // Keep ownership through park(), including a late completion racing
    // downstream disconnect. The idle reader itself must not hold this guard.
    let connection = connection.cloned();
    tokio::spawn(async move {
        let _connection = connection;
        let mut timeout = first;
        let mut last_event = Instant::now();
        let mut output = OutputHistory::new(&history);
        let mut business = false;
        let (stage, reason, close) = loop {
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
                        break ("read", "control_only", None);
                    }
                    timeout = idle.min(budget);
                    continue;
                }
                Ok(Some(Ok(Message::Close(frame)))) => {
                    break ("read", "close", frame.map(|f| u16::from(f.code)));
                }
                Ok(Some(Ok(Message::Binary(_)))) => break ("read", "unexpected_binary", None),
                Ok(Some(Ok(_))) => break ("read", "unexpected_frame", None),
                Ok(Some(Err(err))) => break ("read", transport_reason(&err), None),
                Ok(None) => break ("read", "eof", None),
                Err(_) => {
                    break (
                        "read",
                        if business {
                            "idle_timeout"
                        } else {
                            "first_timeout"
                        },
                        None,
                    );
                }
            };
            if text.trim().is_empty() {
                timeout = idle.min(idle.saturating_mul(2).saturating_sub(last_event.elapsed()));
                if timeout.is_zero() {
                    break ("read", "control_only", None);
                }
                continue;
            }
            let Ok(mut event) = serde_json::from_str::<Value>(&text) else {
                break ("decode", "invalid_json", None);
            };
            if recovery.is_some()
                && let Some(full) = recover_rejected(&event, &mut recovery)
                && !cancel.is_cancelled()
                && !tx.is_closed()
                && let Ok(Some(current)) = slot.record()
                && current["enabled"] == true
                && current["revision"] == record["revision"]
                && current["access_token"] == record["access_token"]
                && valid(&current)
                && slot.ensure_owner(&current).is_ok()
            {
                tracing::info!(
                    stage = "recover",
                    mode,
                    reason = "explicit_parent_rejection",
                    "SIWC full history retry"
                );
                let Ok(wire) = serde_json::to_vec(&full) else {
                    break ("recover", "encode", None);
                };
                drop(full);
                if cancel.is_cancelled() || tx.is_closed() {
                    return;
                }
                match tokio::select! {
                    _=cancel.cancelled()=>return,
                    _=tx.closed()=>return,
                    result=tokio::time::timeout(first, send_create(&mut ws,wire.into()))=>result,
                } {
                    Ok(Ok(())) => {}
                    Ok(Err(err)) => break ("recover", transport_reason(&err), None),
                    Err(_) => break ("recover", "timeout", None),
                }
                last_event = Instant::now();
                timeout = first;
                continue;
            }
            normalize_terminal(&mut event);
            let control = is_control(&event);
            if event["type"] == "response.output_item.done" {
                output.observe(&event);
            }
            let completed = (event["type"] == "response.completed").then(|| {
                std::mem::replace(&mut output, OutputHistory::new(&history))
                    .finish(history.clone(), &event)
            });
            mapping.restore(&mut event);
            let kind = event["type"].as_str().unwrap_or_default();
            if matches!(kind, "response.failed" | "error") {
                tracing::warn!(
                    stage = "upstream",
                    mode,
                    parent_match = has_parent || mode == "verified_prefix",
                    reason = if rejected_parent(&event) {
                        "parent_rejected"
                    } else {
                        "no_safe_retry"
                    },
                    "SIWC turn rejected"
                );
            }
            if !kind
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
                || kind.is_empty()
            {
                break ("decode", "invalid_event_type", None);
            }
            let sse = Bytes::from(format!("event: {kind}\ndata: {}\n\n", event));
            if let Some(history) = completed {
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
            if !control {
                business = true;
                last_event = Instant::now();
            }
            timeout = idle.min(idle.saturating_mul(2).saturating_sub(last_event.elapsed()));
            if timeout.is_zero() {
                break ("read", "control_only", None);
            }
        };
        diagnostics.record(stage, reason, started, business, close);
        tracing::warn!(
            stage,
            reason,
            business,
            close,
            "SIWC stream ended without a terminal event"
        );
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

    #[test]
    fn catalog_expiry_after_admission_keeps_parent_and_explicit_tier_rules() {
        use crate::unified::key_speed::Tier;
        let mut env: CodexKernelEnvelope = serde_json::from_value(json!({
            "body":{"model":"gpt-6.3-astra","service_tier":"priority",
                "input":[{"type":"function_call_output","call_id":"c","output":"ok"}]},
            "headers":{}, "session":{"session_id":"fixture","previous_response_id":"resp_parent"},
            "stream":true
        }))
        .unwrap();
        let mut grant = json!({"models_fetched_at":now(),"models":[{
            "id":"gpt-6.3-astra","visible":true,"catalog":{"supported_in_api":true,
                "service_tiers":[{"id":"priority"}]}}]});
        let mut tier = Tier::Fast;
        let fresh = prepare_for_grant(&mut env, true, &grant, None, Some(&mut tier)).unwrap();
        assert_eq!(fresh["service_tier"], "priority");
        grant["models_fetched_at"] = json!(now() - 600_000);
        let sent = prepare_for_grant(&mut env, true, &grant, None, Some(&mut tier)).unwrap();
        assert_eq!(tier, Tier::Standard);
        assert!(sent.get("service_tier").is_none());
        assert_eq!(sent["previous_response_id"], "resp_parent");
        assert_eq!(sent["input"], fresh["input"]);
        assert_eq!(sent["prompt_cache_key"], fresh["prompt_cache_key"]);

        // Without key override the caller's explicit choice must still be checked.
        grant["models"][0]["catalog"]["service_tiers"] = json!([]);
        env.set_service_tier(Some("priority"));
        assert!(matches!(prepare_for_grant(&mut env,true,&grant,None,None),
            Err(GatewayError::Blocked {code, ..}) if code=="siwc_speed_unavailable"));
        grant["models"] = json!([]);
        assert!(
            matches!(prepare_for_grant(&mut env,true,&grant,None,Some(&mut tier)),
            Err(GatewayError::Blocked {code, ..}) if code=="siwc_model_unavailable")
        );
    }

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
            assert_eq!(frame(&mut delta, Some(&parent), None).unwrap().0.len, 1);
            assert!(take_live(key, binding, Some(id)).is_err());
        }
    }

    #[test]
    fn siwc_agent_history_keeps_readable_parts_without_promoting_protected_payloads() {
        let mut body = prepare(json!({"model":"gpt-test","multi_agent":{},"input":[
            {"type":"agent_message","content":[
                {"type":"input_text","text":"Task name: /root/check\nPayload:\n"},
                {"type":"encrypted_content","encrypted_content":"opaque-task"},
                {"type":"input_text","text":"visible context"}
            ]},
            {"type":"agent_message","content":[{"type":"encrypted_content","encrypted_content":"opaque-only"}]},
            {"type":"agent_message","content":[{"type":"input_text","text":"follow up"}]},
            {"type":"reasoning","encrypted_content":"reasoning-test"},
            {"type":"compaction","encrypted_content":"summary-test"},
            {"type":"agent_message","text":"follow up"},
            {"type":"agent_message","message":"follow up"},
            {"type":"agent_message","content":"follow up"}
        ]}),None).unwrap();
        assert!(body.get("multi_agent").is_none());
        assert!(!body.to_string().contains("opaque-"));
        assert!(!body.to_string().contains("agent_message"));
        let mut ws = body.clone();
        frame(&mut ws, None, None).unwrap();
        inline_history(&mut body);
        assert_eq!(ws["input"], body["input"]);
        let items = &body["input"];
        assert_eq!(items[0]["role"], "user");
        assert_eq!(
            items[0]["content"][0]["text"],
            "Task name: /root/check\nPayload:\n"
        );
        assert_eq!(items[0]["content"][1]["type"], "input_text");
        assert_eq!(items[0]["content"][2]["text"], "visible context");
        assert!(nonempty(&items[1]["content"][0]["text"]));
        assert_eq!(
            items[2],
            json!({"type":"message","role":"user","content":[{"type":"input_text","text":"follow up"}]})
        );
        assert_eq!(items[3]["encrypted_content"], "reasoning-test");
        assert_eq!(items[4]["encrypted_content"], "summary-test");
        for direct in &items.as_array().unwrap()[5..] {
            assert_eq!(direct, &items[2]);
        }
    }

    #[test]
    fn siwc_tool_audio_preserves_outputs_on_continuation_and_replay() {
        let call = json!({"type":"function_call","call_id":"c","name":"wait","arguments":"{}"});
        let text = json!({"type":"input_text","text":"result"});
        let audio = json!({"type":"input_audio","audio_url":"data:audio/wav;base64,UklGRg=="});
        let image = json!({"type":"input_image","image_url":"data:image/png;base64,AAAA"});
        let next = json!({"type":"message","role":"user","content":"continue"});
        let mut body = prepare(json!({"model":"gpt-test","input":[
            call, {"type":"function_call_output","call_id":"c","output":[text,audio,image]}, next
        ]}),None).unwrap();
        let out = &body["input"][1]["output"];
        assert_eq!(out[0], text);
        assert_eq!(out[1]["type"], "input_text");
        assert!(out[1]["text"].as_str().unwrap().contains("audio"));
        assert_eq!(out[2], image);
        assert!(!body.to_string().contains("audio_url"));
        let mut parent = Live {
            binding: [0; 32],
            socket: None,
            at: Instant::now(),
            response_id: "parent".into(),
            history: Prefix::default(),
            mapping: Mapping::default(),
        };
        parent.history.push(&call);
        let mut http = body.clone();
        inline_history(&mut http);
        let (_, prefix) = frame(&mut body, Some(&parent), None).unwrap();
        assert_eq!(body["previous_response_id"], "parent");
        assert_eq!(body["input"][0]["call_id"], "c");
        assert_eq!(body["input"][1], next);
        assert_eq!(
            restore_full(body, prefix.unwrap()).unwrap()["input"],
            http["input"]
        );
    }

    #[test]
    fn siwc_tool_audio_only_keeps_a_result_and_does_not_drop_user_audio() {
        let audio = json!({"type":"input_audio","input_audio":{"data":"AA==","format":"wav"}});
        let result = json!({"type":"custom_tool_call_output","call_id":"c","output":[audio]});
        let body = prepare(json!({"model":"gpt-test","input":[result]}), None).unwrap();
        assert_eq!(body["input"][0]["call_id"], "c");
        assert_eq!(body["input"][0]["output"][0]["type"], "input_text");
        assert!(!body.to_string().contains("AA=="));
        for item in [
            audio.clone(),
            json!({"type":"message","role":"user","content":[audio]}),
        ] {
            assert!(
                matches!(prepare(json!({"model":"gpt-test","input":[result,item]}),None),
                Err(GatewayError::Blocked {http_status:400,code,..}) if code=="siwc_unsupported_request")
            );
        }
    }

    #[test]
    fn siwc_inline_checkpoint_preserves_config_and_calls_not_stale_ids() {
        let mut supplied = vec![
            json!({"type":"message","role":"user","content":"keep"}),
            json!({"type":"compaction","encrypted_content":"a"}),
        ];
        normalize_compaction(&mut supplied);
        assert_eq!(supplied.len(), 2);
        assert!(
            restore_full(
                json!({"input":[{"type":"function_call_output","call_id":"orphan","output":"ok"}]}),
                vec![]
            )
            .is_none()
        );
        let mut body = json!({"input":[
            {"type":"additional_tools","tools":[]},
            {"type":"message","role":"user","content":"old"},
            {"type":"function_call","id":"f","call_id":"pair","name":"read","arguments":"{}"},
            {"type":"compaction_trigger"},
            {"type":"compaction","id":"old","encrypted_content":"old"},
            {"type":"compactionSummary","id":"c","encrypted_content":"opaque"},
            {"type":"function_call_output","id":"result","call_id":"pair","output":"ok"},
            {"type":"reasoning","id":"r","encrypted_content":"cipher"},
            {"type":"compaction_trigger"},{"type":"compaction_trigger"}
        ]});
        normalize_compaction(body["input"].as_array_mut().unwrap());
        inline_history(&mut body);
        assert_eq!(body["input"].as_array().unwrap().len(), 6);
        assert_eq!(body["input"][0]["type"], "additional_tools");
        assert_eq!(body["input"][1]["call_id"], "pair");
        assert_eq!(body["input"][2]["encrypted_content"], "opaque");
        assert_eq!(body["input"][3]["call_id"], "pair");
        assert_eq!(body["input"][4]["encrypted_content"], "cipher");
        assert_eq!(body["input"][5]["type"], "compaction_trigger");
        assert!(
            body["input"]
                .as_array()
                .unwrap()
                .iter()
                .all(|i| i.get("id").is_none())
        );
        assert!(
            restore_full(
                json!({"input":[]}),
                vec![json!({"type":"item_reference","id":"missing"})]
            )
            .is_none()
        );
        assert!(rejected_parent(
            &json!({"type":"error","status":400,"error":{"type":"invalid_request_error","code":"validation_error","param":"previous_response_id"}})
        ));
    }

    #[test]
    fn siwc_failed_frames_need_real_paired_output_before_first_business_event() {
        let call =
            json!({"type":"function_call","call_id":"call_one","name":"read","arguments":"{}"});
        let make = || {
            Some((
                json!({"previous_response_id":"p","input":[{"type":"function_call_output","call_id":"call_one","output":"ok"}]}),
                vec![call.clone()],
            ))
        };
        let failed = json!({"type":"response.failed","response":{"status":"failed","error":{"code":"validation_error","message":"No tool output found for function call call_one."}}});
        let mut recovery = make();
        assert!(recover_rejected(&json!({"type":"ping"}), &mut recovery).is_none());
        let full = recover_rejected(&failed, &mut recovery).unwrap();
        assert_eq!(full["input"][0], call);
        assert!(recover_rejected(&failed, &mut recovery).is_none());
        for kind in ["response.created", "response.output_text.delta", "error"] {
            let mut recovery = make();
            assert!(recover_rejected(&json!({"type":kind}), &mut recovery).is_none());
            assert!(recover_rejected(&failed, &mut recovery).is_none());
        }
        let mut other = failed.clone();
        other["response"]["error"]["message"] =
            json!("No tool output found for function call call_other.");
        assert!(recover_rejected(&other, &mut make()).is_none());
        other["response"]["error"]["code"] = json!("unsupported_persisted_item_context");
        assert!(recover_rejected(&other, &mut make()).is_some());
        other["response"]["usage"] = json!({"output_tokens":1});
        assert!(recover_rejected(&other, &mut make()).is_none());
        let mut checkpoint = vec![
            json!({"type":"custom_tool_call","call_id":"call_one"}),
            call.clone(),
            json!({"type":"compaction_trigger"}),
            json!({"type":"compaction","encrypted_content":"a"}),
            json!({"type":"function_call_output","call_id":"call_one","output":"ok"}),
        ];
        normalize_compaction(&mut checkpoint);
        assert_eq!(checkpoint.len(), 3);
        assert_eq!(checkpoint[0], call);
    }

    #[test]
    fn siwc_recovery_only_uses_complete_history_on_explicit_parent_rejection() {
        let first = json!({"type":"message","role":"user","content":"question"});
        let call = json!({"type":"function_call","id":"fc_test","call_id":"call_1","name":"test","arguments":"{}"});
        let result = json!({"type":"function_call_output","call_id":"call_1","output":"ok"});
        let mut parent = Live {
            binding: [0; 32],
            socket: None,
            at: Instant::now(),
            response_id: "raw_parent".into(),
            history: Prefix::default(),
            mapping: Mapping::default(),
        };
        parent.history.push(&first);
        parent.history.push(&call);
        let mut body = json!({"input":[first,call,result],"store":false});
        let (_, prefix) = frame(&mut body, Some(&parent), None).unwrap();
        assert_eq!(body["input"], json!([result]));
        assert_eq!(body["previous_response_id"], "raw_parent");
        let full = restore_full(body, prefix.unwrap()).unwrap();
        assert!(full.get("previous_response_id").is_none());
        assert!(full["input"][1].get("id").is_none());
        assert_eq!(full["input"][1]["call_id"], "call_1");
        assert_eq!(full["input"][2], result);
        let mut raw = json!({"input":[result],"previous_response_id":"resp_raw_parent"});
        assert!(frame(&mut raw, Some(&parent), None).unwrap().1.is_none());
        assert_eq!(raw["previous_response_id"], "raw_parent");
        let mut compact = json!({"input":[first,call,{"type":"compaction_trigger"}]});
        assert!(
            frame(&mut compact, Some(&parent), None)
                .unwrap()
                .1
                .is_none()
        );
        assert!(compact.get("previous_response_id").is_none());
        let mut error = json!({"type":"error","status":400,"error":{"type":"invalid_request_error","code":"unsupported_persisted_item_context"}});
        assert!(rejected_parent(&error));
        error["status"] = json!(502);
        assert!(!rejected_parent(&error));
        error["status"] = json!(400);
        error["error"]["code"] = json!("validation_error");
        assert!(!rejected_parent(&error));
        assert!(idle_control(r#"{"type":"codex.rate_limits"}"#));
        assert!(!idle_control(r#"{"type":"response.failed"}"#));
        assert!(!idle_control("not JSON"));
    }

    #[test]
    fn local_compaction_forces_one_full_frame_then_allows_a_new_prefix() {
        let mut turn = WsTurn {
            connection: Default::default(),
            local_compaction: true,
        };
        let same = json!({"type":"message","role":"developer","content":"instructions"});
        let mut parent = Live {
            binding: [0; 32],
            socket: None,
            at: Instant::now(),
            response_id: "before".into(),
            history: Prefix::default(),
            mapping: Mapping::default(),
        };
        parent.history.push(&same);
        let full = json!([same, {"type":"message","role":"user","content":"summary"}]);
        let mut body = json!({"input":full,"stream":true});
        let (history, omitted) = frame(&mut body, Some(&parent), Some(&turn)).unwrap();
        assert!(omitted.is_none());
        assert!(body.get("previous_response_id").is_none());
        assert_eq!(body["input"], full);
        parent.history = history;
        parent.response_id = "after".into();
        turn.local_compaction = false;
        let delta = json!({"type":"message","role":"user","content":"continue"});
        body["input"].as_array_mut().unwrap().push(delta.clone());
        let (_, prefix) = frame(&mut body, Some(&parent), Some(&turn)).unwrap();
        assert_eq!(prefix.as_ref(), full.as_array());
        assert_eq!(body["previous_response_id"], "after");
        assert_eq!(body["input"], json!([delta]));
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

    #[tokio::test]
    async fn chunked_create_is_one_masked_text_message_even_across_utf8_boundaries() {
        use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
        let (a, b) = tokio::io::duplex(8192);
        let mut sender = WebSocketStream::from_raw_socket(a, Role::Client, None).await;
        let config = WebSocketConfig::default().max_frame_size(Some(CHUNK));
        let mut peer = WebSocketStream::from_raw_socket(b, Role::Server, Some(config)).await;
        for size in [1, CHUNK - 1, CHUNK, CHUNK * 7] {
            let text = format!("{}测试", "x".repeat(size));
            let (sent, received) = tokio::join!(
                send_create(&mut sender, Bytes::from(text.clone())),
                peer.next()
            );
            sent.unwrap();
            assert_eq!(received.unwrap().unwrap(), Message::text(text));
        }
    }

    #[test]
    fn done_terminal_retains_usage_and_builds_only_verified_prefixes() {
        let item = json!({"type":"function_call","call_id":"f","arguments":"{}","name":"read"});
        let mut full = Prefix::default();
        full.push(&item);
        let mut expected = Sha256::new();
        expected.update(item.to_string());
        expected.update(b"\n");
        assert_eq!(expected.finalize(), full.hash.clone().finalize());
        for (status, kind) in [
            ("completed", "response.completed"),
            ("failed", "response.failed"),
            ("incomplete", "response.incomplete"),
            ("cancelled", "response.incomplete"),
        ] {
            let mut end = json!({"type":"response.done","response":{"status":status,"id":"r","output":[],"usage":{"input_tokens":42}}});
            normalize_terminal(&mut end);
            assert_eq!(end["type"], kind);
            assert_eq!(end["response"]["usage"]["input_tokens"], 42);
            for (index, ok) in [(0, true), (2, false)] {
                let mut stream = OutputHistory::new(&Prefix::default());
                stream.observe(&json!({"output_index":index,"item":item}));
                assert_eq!(stream.finish(Prefix::default(), &end).matches(&full), ok);
            }
        }
        let mut end = json!({"type":"response.completed","response":{"error":{"code":"failure"}}});
        normalize_terminal(&mut end);
        assert_eq!(end["type"], "response.failed");
        let mut stream = OutputHistory::new(&Prefix::default());
        stream.observe(&json!({"output_index":0,"item":item}));
        assert!(
            stream
                .finish(Prefix::default(), &json!({"response":{"output":[item]}}))
                .matches(&full)
        );
    }

    #[test]
    fn prefix_covers_only_lossless_message_rewrites() {
        let prefix = |item: &Value| {
            let mut p = Prefix::default();
            p.push(item);
            p
        };
        let raw = json!({"type":"message","role":"user","content":"same"});
        let normalized =
            json!({"role":"user","type":"message","content":[{"type":"input_text","text":"same"}]});
        assert!(prefix(&raw).matches(&prefix(&normalized)));
        let reply = json!({"type":"message","role":"assistant","content":[{"type":"output_text","text":"same"}]});
        let rendered = json!({"type":"message","content":[{"type":"output_text","text":"same","annotations":[]}],"role":"assistant","status":"completed"});
        assert!(prefix(&reply).matches(&prefix(&rendered)));
        assert!(!prefix(&raw).matches(&prefix(&reply)));
        let mut local = rendered.clone();
        local["id"] = json!("generated_id");
        let parent = Live {
            binding: [0; 32],
            socket: None,
            at: Instant::now(),
            response_id: "parent".into(),
            history: prefix(&reply),
            mapping: Mapping::default(),
        };
        let mut next = json!({"input":[local,raw]});
        let (_, removed) = frame(&mut next, Some(&parent), None).unwrap();
        assert_eq!(removed, Some(vec![local.clone()]));
        assert_eq!(next["input"], json!([raw]));
        let mut referenced = json!({"input":[local,{"type":"item_reference","id":"generated_id"}]});
        assert!(
            frame(&mut referenced, Some(&parent), None)
                .unwrap()
                .1
                .is_none()
        );
        assert_eq!(referenced["input"][0]["id"], "generated_id");
        for key in ["phase", "extra", "status"] {
            let mut other = rendered.clone();
            other[key] = json!("changed");
            assert!(!prefix(&other).matches(&prefix(&reply)));
        }
        let mut other = rendered.clone();
        other["content"][0]["annotations"] = json!([{"type":"file_citation"}]);
        assert!(!prefix(&other).matches(&prefix(&reply)));
        let mut changed = raw.clone();
        changed["content"] = json!("same ");
        assert!(!prefix(&raw).matches(&prefix(&changed)));
    }

    #[test]
    fn unknown_outcome_records_only_first_safe_transport_diagnostic() {
        let diag = TurnDiagnostics::default();
        let observer = diag.clone();
        let _ = diag.record("read", "close", Instant::now(), true, Some(1001));
        let _ = diag.record("read", "eof", Instant::now(), true, None);
        let v = observer.detail().unwrap();
        assert_eq!(v["reason"], "close");
        assert_eq!(v["close_code"], 1001);
        assert!(v["business_event"].as_bool().unwrap());
        assert_eq!(v.as_object().unwrap().len(), 5);
    }

    #[test]
    fn ws_transport_failures_are_distinct_and_never_include_peer_text() {
        use std::io::{Error as Io, ErrorKind};
        use tokio_tungstenite::tungstenite::{Error, error::ProtocolError};
        for (error, reason) in [
            (
                Error::Io(Io::new(ErrorKind::ConnectionReset, "private")),
                "connection_reset",
            ),
            (
                Error::Io(Io::new(ErrorKind::UnexpectedEof, "private")),
                "eof",
            ),
            (
                Error::Io(Io::new(ErrorKind::BrokenPipe, "private")),
                "broken_pipe",
            ),
            (
                Error::Protocol(ProtocolError::ResetWithoutClosingHandshake),
                "no_close_handshake",
            ),
            (Error::Utf8("private".to_owned()), "invalid_utf8"),
        ] {
            assert_eq!(transport_reason(&error), reason);
        }
    }
}
