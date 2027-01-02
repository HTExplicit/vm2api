use serde_json::json;
use std::borrow::Cow;
use std::collections::{BTreeMap, HashMap, VecDeque};

pub(super) fn is_responses_websocket_enabled(routing_raw: &serde_json::Value) -> bool {
    gateway_proto::is_responses_websocket_enabled(routing_raw)
}

pub(super) fn codex_upstream_transport_is_http(routing_raw: &serde_json::Value) -> bool {
    gateway_proto::codex_upstream_transport_is_http(routing_raw)
}

pub(crate) const RESPONSES_WS_QUEUE_LIMIT: usize = 32;
pub(crate) const RESPONSES_WS_REPLAY_MAX_ITEMS: usize = 32;
pub(crate) const RESPONSES_WS_REPLAY_MAX_BYTES: usize = 8 * 1024 * 1024;

const WS_CALLER_SESSION_BODY_KEYS: &[&str] = &[
    "session_id",
    "conversation_id",
    "thread_id",
    "prompt_cache_key",
    "conversation",
];
// turn_id changes on every request and must neither seed nor be inherited by a session.
const WS_CLIENT_METADATA_SESSION_KEYS: &[&str] = &["session_id", "conversation_id", "thread_id"];
const WS_INHERITED_RESPONSE_CONFIG_KEYS: &[&str] = &[
    "model",
    "instructions",
    "tools",
    "tool_choice",
    "parallel_tool_calls",
    "reasoning",
    "text",
    "include",
    "truncation",
];
pub(super) const WS_UPGRADE_SCOPED_SESSION_HEADERS: &[&str] = &[
    "session-id",
    "session_id",
    "x-session-id",
    "x-conversation-id",
    "conversation_id",
    "x-codex-window-id",
    "x-codex-turn-state",
    "x-codex-turn-metadata",
    "x-codex-parent-thread-id",
];

pub(crate) fn ws_error_frame_value(
    status: u16,
    err_type: &str,
    code: &str,
    message: impl Into<String>,
    param: Option<&str>,
    details: Option<serde_json::Value>,
    request_id: Option<&str>,
) -> serde_json::Value {
    let mut err = serde_json::Map::new();
    err.insert("type".to_owned(), json!(err_type));
    err.insert("code".to_owned(), json!(code));
    err.insert("message".to_owned(), json!(message.into()));
    if let Some(p) = param.filter(|s| !s.is_empty()) {
        err.insert("param".to_owned(), json!(p));
    }
    if let Some(serde_json::Value::Object(d)) = details {
        if !d.is_empty() {
            err.insert("details".to_owned(), serde_json::Value::Object(d));
        }
    }
    let mut event = serde_json::Map::new();
    event.insert("type".to_owned(), json!("error"));
    event.insert("status".to_owned(), json!(status));
    event.insert("error".to_owned(), serde_json::Value::Object(err));
    if let Some(rid) = request_id.filter(|s| !s.is_empty()) {
        event.insert("request_id".to_owned(), json!(rid));
        event.insert(
            "headers".to_owned(),
            json!({
                "x-request-id": rid,
                "x-gateway-request-id": rid,
            }),
        );
    }
    serde_json::Value::Object(event)
}

pub(crate) fn ws_error_frame(
    status: u16,
    err_type: &str,
    code: &str,
    message: impl Into<String>,
    param: Option<&str>,
    details: Option<serde_json::Value>,
    request_id: Option<&str>,
) -> String {
    ws_error_frame_value(status, err_type, code, message, param, details, request_id).to_string()
}

pub(super) fn ws_retry_after(frame: &mut serde_json::Value, seconds: Option<u64>) {
    if !matches!(frame["status"].as_u64(), Some(429 | 503)) {
        return;
    }
    if let Some(delay) = seconds.filter(|s| (1..=605_100).contains(s)) {
        frame["headers"]["retry-after"] = json!(delay.to_string());
    }
}

pub(super) fn ws_rendered_error_frame(
    response: &gateway_proto::wire::RenderedClientResponse,
) -> serde_json::Value {
    let mut frame = ws_http_error_to_frame(response.status.as_u16(), &response.body);
    if super::unified_http::retry_veto(&response.headers) {
        frame["headers"]["x-should-retry"] = json!("false");
    }
    let values = response.headers.get_all(http::header::RETRY_AFTER);
    let mut values = values.iter();
    if let (Some(raw), None) = (values.next(), values.next()) {
        let seconds = raw
            .to_str()
            .ok()
            .filter(|s| !s.is_empty() && s.len() <= 6 && s.bytes().all(|b| b.is_ascii_digit()))
            .and_then(|s| s.parse::<u64>().ok());
        ws_retry_after(&mut frame, seconds);
    }
    frame
}

pub(crate) fn ws_http_error_to_frame(status: u16, raw_body: &[u8]) -> serde_json::Value {
    let parsed: Option<serde_json::Value> = serde_json::from_slice(raw_body).ok();
    let err = parsed
        .as_ref()
        .and_then(|v| v.get("error").or(Some(v)))
        .and_then(serde_json::Value::as_object);
    if let Some(err_obj) = err {
        let code = err_obj
            .get("code")
            .and_then(serde_json::Value::as_str)
            .filter(|s| !s.is_empty());
        let message = err_obj
            .get("message")
            .and_then(serde_json::Value::as_str)
            .filter(|s| !s.is_empty());
        let err_type = err_obj
            .get("type")
            .and_then(serde_json::Value::as_str)
            .filter(|s| !s.is_empty());
        if code.is_some() || message.is_some() || err_type.is_some() {
            let eff_status = if status >= 400 { status } else { 400 };
            let param = err_obj
                .get("param")
                .and_then(serde_json::Value::as_str)
                .filter(|s| !s.is_empty());
            let details = err_obj.get("details").filter(|v| v.is_object()).cloned();
            return ws_error_frame_value(
                eff_status,
                err_type.unwrap_or("invalid_request_error"),
                code.unwrap_or("invalid_request_error"),
                message.unwrap_or("request failed"),
                param,
                details,
                None,
            );
        }
    }
    let eff_status = if status >= 400 { status } else { 502 };
    ws_error_frame_value(
        eff_status,
        "api_error",
        "upstream_error",
        "Upstream request failed",
        None,
        None,
        None,
    )
}

pub(crate) fn is_ws_protocol_warmup(body: &serde_json::Map<String, serde_json::Value>) -> bool {
    body.get("generate") == Some(&serde_json::Value::Bool(false))
        && body.get("store") != Some(&serde_json::Value::Bool(true))
}

// An implicit turn can be a new client-side compaction transcript even
// without assistant messages or an encrypted checkpoint. Decide once on
// the original response.create input, before admission or history expansion.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum WsTurnKind {
    Standard,
    Warmup,
    LocalCompaction,
}

// Codex local compaction wire marker. Match the entire first line, including
// the newline. A request to summarize, or a quote later in a prompt, is a delta.
pub(super) const CODEX_SUMMARY_LINE: &str = concat!(
    "Another language model started to solve this problem and produced a summary of its thinking process. ",
    "You also have access to the state of the tools that were used by that language model. ",
    "Use this to build on the work that has already been done and avoid duplicating work. ",
    "Here is the summary produced by the other language model, use the information in this summary to assist with your own analysis:\n"
);

fn begins_with_summary(content: &serde_json::Value) -> bool {
    if let Some(text) = content.as_str() {
        return text.starts_with(CODEX_SUMMARY_LINE);
    }
    // Text may span several content parts. Compare at most one marker's
    // worth of bytes, without assembling a copy of the message or images.
    let mut remaining = CODEX_SUMMARY_LINE.as_bytes();
    for part in content.as_array().into_iter().flatten() {
        if part["type"] != "input_text" {
            continue;
        }
        let Some(text) = part["text"].as_str() else {
            return false;
        };
        let n = remaining.len().min(text.len());
        if remaining[..n] != text.as_bytes()[..n] {
            return false;
        }
        remaining = &remaining[n..];
        if remaining.is_empty() {
            return true;
        }
    }
    false
}

fn local_compaction_input(input: &[serde_json::Value]) -> bool {
    let mut summary = false;
    for (index, item) in input.iter().enumerate() {
        match (item.get("type"), item["role"].as_str()) {
            (Some(kind), Some("developer")) if index == 0 && kind == "additional_tools" => {
                if !item["tools"].as_array().is_some_and(|tools| {
                    tools.iter().all(|tool| {
                        tool["type"]
                            .as_str()
                            .is_some_and(|name| !name.trim().is_empty())
                    })
                }) {
                    return false;
                }
            }
            (kind, Some(role @ ("user" | "developer"))) if kind.is_none_or(|t| t == "message") => {
                if !(item["content"].is_string() || item["content"].is_array()) {
                    return false;
                }
                if role == "user" && !summary {
                    summary = begins_with_summary(&item["content"]);
                }
            }
            _ => return false,
        }
    }
    summary
}

impl WsTurnKind {
    pub(super) fn classify(body: &serde_json::Map<String, serde_json::Value>) -> Self {
        if is_ws_protocol_warmup(body) {
            Self::Warmup
        } else if !body.contains_key("previous_response_id")
            && body
                .get("input")
                .and_then(serde_json::Value::as_array)
                .is_some_and(|v| local_compaction_input(v))
        {
            Self::LocalCompaction
        } else {
            Self::Standard
        }
    }
}

pub(crate) fn decode_ws_response_create_frame(
    frame_bytes: &[u8],
) -> Result<serde_json::Map<String, serde_json::Value>, serde_json::Value> {
    let root: serde_json::Value = serde_json::from_slice(frame_bytes).map_err(|_| {
        ws_error_frame_value(
            400,
            "invalid_request_error",
            "invalid_json",
            "response.create frame must be valid JSON",
            None,
            None,
            None,
        )
    })?;
    let mut outer = match root {
        serde_json::Value::Object(m) => m,
        _ => {
            return Err(ws_error_frame_value(
                400,
                "invalid_request_error",
                "invalid_value",
                "response.create frame must be a JSON object",
                Some("type"),
                None,
                None,
            ));
        }
    };
    if outer.get("type").and_then(serde_json::Value::as_str) != Some("response.create") {
        return Err(ws_error_frame_value(
            400,
            "invalid_request_error",
            "invalid_value",
            "unsupported Responses WebSocket message type",
            Some("type"),
            None,
            None,
        ));
    }
    if let Some(stream_val) = outer.get("stream") {
        if stream_val != &serde_json::Value::Bool(true) {
            return Err(ws_error_frame_value(
                400,
                "invalid_request_error",
                "websocket_stream_false",
                "Responses WebSocket requests require stream=true",
                Some("stream"),
                None,
                None,
            ));
        }
    }

    let outer_generate = outer.get("generate").cloned();
    let outer_store = outer.get("store").cloned();
    // A caller can explicitly clear the parent with null or an empty
    // string. Preserve key presence for nested frames too.
    if let Some(inner_val) = outer.remove("response") {
        let mut merged = match inner_val {
            serde_json::Value::Object(m) => m,
            _ => {
                return Err(ws_error_frame_value(
                    400,
                    "invalid_request_error",
                    "invalid_value",
                    "`response.create` inner `response` must be an object",
                    Some("response"),
                    None,
                    None,
                ));
            }
        };
        if let Some(stream_val) = merged.get("stream") {
            if stream_val != &serde_json::Value::Bool(true) {
                return Err(ws_error_frame_value(
                    400,
                    "invalid_request_error",
                    "websocket_stream_false",
                    "Responses WebSocket requests require stream=true",
                    Some("stream"),
                    None,
                    None,
                ));
            }
        }
        if !merged.contains_key("generate") {
            if let Some(g) = outer_generate {
                merged.insert("generate".to_owned(), g);
            }
        }
        if !merged.contains_key("store") {
            if let Some(s) = outer_store {
                merged.insert("store".to_owned(), s);
            }
        }
        if !merged.contains_key("previous_response_id")
            && let Some(parent) = outer.remove("previous_response_id")
        {
            merged.insert("previous_response_id".into(), parent);
        }
        for &key in WS_CALLER_SESSION_BODY_KEYS
            .iter()
            .chain(&["stream_id", "client_metadata"])
        {
            if !merged.contains_key(key)
                && let Some(v) = outer.remove(key)
            {
                merged.insert(key.to_owned(), v);
            }
        }
        merged.insert("stream".to_owned(), serde_json::Value::Bool(true));
        return Ok(merged);
    }

    outer.remove("type");
    outer.insert("stream".to_owned(), serde_json::Value::Bool(true));
    Ok(outer)
}

#[derive(serde::Deserialize)]
struct WsInterruptFramePeek<'a> {
    #[serde(default, borrow)]
    previous_response_id: Option<std::borrow::Cow<'a, str>>,
    #[serde(default, borrow)]
    response_id: Option<std::borrow::Cow<'a, str>>,
    #[serde(default, borrow)]
    mode: Option<std::borrow::Cow<'a, str>>,
}

pub(crate) fn interrupt_target_response_id(frame_bytes: &[u8]) -> Option<String> {
    let peek: WsInterruptFramePeek<'_> = serde_json::from_slice(frame_bytes).ok()?;
    peek.previous_response_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            peek.response_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .map(str::to_owned)
}

pub(crate) fn response_interrupt_accepted_frame(frame_bytes: &[u8]) -> serde_json::Value {
    let mut frame = serde_json::Map::new();
    frame.insert("type".to_owned(), json!("response.interrupt.accepted"));
    if let Ok(peek) = serde_json::from_slice::<WsInterruptFramePeek<'_>>(frame_bytes) {
        let prev = peek
            .previous_response_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let resp = peek
            .response_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if let Some(p) = prev {
            frame.insert("previous_response_id".to_owned(), json!(p));
        } else if let Some(r) = resp {
            frame.insert("response_id".to_owned(), json!(r));
        }
        if let Some(m) = peek.mode.as_deref().filter(|s| !s.is_empty()) {
            frame.insert("mode".to_owned(), json!(m));
        }
    }
    serde_json::Value::Object(frame)
}

pub(super) fn ws_frame_body_session_fields(
    body: &serde_json::Map<String, serde_json::Value>,
) -> Option<serde_json::Map<String, serde_json::Value>> {
    let mut out = serde_json::Map::new();
    for key in WS_CALLER_SESSION_BODY_KEYS
        .iter()
        .copied()
        .chain(["stream_id"])
    {
        if let Some(s) = body
            .get(key)
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            out.insert(key.to_owned(), json!(s));
        }
    }
    if let Some(meta) = body
        .get("client_metadata")
        .and_then(serde_json::Value::as_object)
    {
        let mut meta_out = serde_json::Map::new();
        for &key in WS_CLIENT_METADATA_SESSION_KEYS {
            if let Some(s) = meta
                .get(key)
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                meta_out.insert(key.to_owned(), json!(s));
            }
        }
        if !meta_out.is_empty() {
            out.insert(
                "client_metadata".to_owned(),
                serde_json::Value::Object(meta_out),
            );
        }
    }
    (!out.is_empty()).then_some(out)
}

pub(super) fn ws_frame_body_session_id(
    body: &serde_json::Map<String, serde_json::Value>,
) -> Option<String> {
    for &key in WS_CALLER_SESSION_BODY_KEYS {
        if let Some(s) = body
            .get(key)
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(s.to_owned());
        }
    }
    if let Some(meta) = body
        .get("client_metadata")
        .and_then(serde_json::Value::as_object)
    {
        for &key in WS_CLIENT_METADATA_SESSION_KEYS {
            if let Some(s) = meta
                .get(key)
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                return Some(s.to_owned());
            }
        }
    }
    None
}

pub(super) fn ws_upgrade_header_session_id(headers: &http::HeaderMap) -> Option<String> {
    for &name in &[
        "session-id",
        "session_id",
        "x-session-id",
        "x-conversation-id",
        "conversation_id",
        "x-codex-window-id",
    ] {
        if let Some(s) = headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(s.to_owned());
        }
    }
    None
}

pub(super) fn ws_extract_request_defaults(
    body: &serde_json::Map<String, serde_json::Value>,
) -> Option<serde_json::Map<String, serde_json::Value>> {
    let mut out = serde_json::Map::new();
    for &key in WS_INHERITED_RESPONSE_CONFIG_KEYS {
        if let Some(v) = body.get(key) {
            out.insert(key.to_owned(), v.clone());
        }
    }
    (!out.is_empty()).then_some(out)
}

pub(crate) fn normalize_ws_responses_input(
    input: Option<&serde_json::Value>,
) -> Cow<'_, [serde_json::Value]> {
    match input {
        Some(serde_json::Value::String(s)) if !s.is_empty() => Cow::Owned(vec![
            json!({ "type": "message", "role": "user", "content": s }),
        ]),
        Some(serde_json::Value::Array(items)) => Cow::Borrowed(items),
        _ => Cow::Borrowed(&[]),
    }
}

// Large tool results can exceed the WS cache budget long before the upstream
// context limit. Keep a complete, bounded local copy when it compresses well.
const MAX_SIWC_REPLAY_INPUT: usize = 256 * 1024 * 1024;
// Only the newest oversized snapshot survives eviction. The shared history
// budget covers both plain and compressed entries, including replacement overlap.
const MAX_PACKED_SNAPSHOT: usize = 192 * 1024 * 1024;
use super::large_body::History;

#[derive(Debug)]
struct PackedInput {
    bytes: Box<[u8]>,
    expanded: usize,
    items: usize,
    _budget: History,
}

#[derive(Clone, Debug)]
enum ReplayInput {
    Plain(serde_json::Value),
    Packed(std::sync::Arc<PackedInput>),
}

struct PackedWriter {
    bytes: Vec<u8>,
    fixed: usize,
    reservation: History,
}
impl std::io::Write for PackedWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let next = self.bytes.len().saturating_add(buf.len());
        if next > self.bytes.capacity() {
            let cap = next.next_multiple_of(64 * 1024);
            if !self.reservation.reserve(self.fixed.saturating_add(cap)) {
                return Err(std::io::Error::other("snapshot budget"));
            }
            self.bytes.reserve_exact(cap - self.bytes.len());
        }
        self.bytes.extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

struct Limited<W> {
    inner: W,
    remaining: usize,
}

pub(super) fn serialize_limited(
    body: &serde_json::Map<String, serde_json::Value>,
    limit: usize,
    estimate: usize,
) -> Result<Vec<u8>, serde_json::Error> {
    let mut out = Limited {
        inner: Vec::with_capacity(estimate.min(limit)),
        remaining: limit,
    };
    serde_json::to_writer(&mut out, body)?;
    Ok(out.inner)
}

impl<W: std::io::Write> std::io::Write for Limited<W> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        if buf.len() > self.remaining {
            return Err(std::io::Error::other("SIWC replay input too large"));
        }
        let n = self.inner.write(buf)?;
        self.remaining -= n;
        Ok(n)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

impl ReplayInput {
    fn pack(
        input: &serde_json::Value,
        budget: usize,
        fixed: usize,
    ) -> Option<std::sync::Arc<PackedInput>> {
        let items = input.as_array()?.len();
        if budget == 0 {
            return None;
        }
        let ceiling = if budget == RESPONSES_WS_REPLAY_MAX_BYTES {
            MAX_PACKED_SNAPSHOT
        } else {
            budget
        };
        let limit = ceiling.checked_sub(fixed)?;
        // Stream JSON into zstd. Do not allocate a ceiling-sized buffer for
        // every turn or every decompression.
        let encoder = zstd::stream::write::Encoder::new(
            Limited {
                inner: PackedWriter {
                    bytes: Vec::new(),
                    fixed,
                    reservation: History::new(),
                },
                remaining: limit,
            },
            1,
        )
        .ok()?;
        let mut writer = Limited {
            inner: std::io::BufWriter::new(encoder),
            remaining: MAX_SIWC_REPLAY_INPUT,
        };
        serde_json::to_writer(&mut writer, input).ok()?;
        let expanded = MAX_SIWC_REPLAY_INPUT - writer.remaining;
        let compressed = writer.inner.into_inner().ok()?.finish().ok()?.inner;
        let bytes = compressed.bytes.into_boxed_slice();
        compressed.reservation.shrink(bytes.len() + fixed);
        Some(std::sync::Arc::new(PackedInput {
            bytes,
            expanded,
            items,
            _budget: compressed.reservation,
        }))
    }

    fn items(&self) -> Result<Vec<serde_json::Value>, serde_json::Value> {
        match self {
            Self::Plain(input) => Ok(normalize_ws_responses_input(Some(input)).into_owned()),
            Self::Packed(packed) => {
                let raw = zstd::bulk::decompress(&packed.bytes, packed.expanded)
                    .map_err(|_| ws_previous_not_found())?;
                if raw.len() != packed.expanded {
                    return Err(ws_previous_not_found());
                }
                serde_json::from_slice(&raw).map_err(|_| ws_previous_not_found())
            }
        }
    }
}

#[derive(Clone, Debug)]
pub(crate) struct WsReplaySnapshot {
    pub(crate) metadata: gateway_upstream::ResponseMetadata,
    input: ReplayInput,
    _plain: Option<History>,
    pub(crate) output: Vec<serde_json::Value>,
    pub(crate) session_fields: Option<serde_json::Map<String, serde_json::Value>>,
    pub(crate) request_defaults: Option<serde_json::Map<String, serde_json::Value>>,
    pub(crate) ws_chain_session_id: Option<String>,
    pub(crate) is_warmup: bool,
    local_interrupt: bool,
    bytes: usize,
}

fn restore_session_fields(
    body: &mut serde_json::Map<String, serde_json::Value>,
    fields: Option<&serde_json::Map<String, serde_json::Value>>,
    siwc: bool,
) {
    if siwc && let Some(fields) = fields {
        // A per-turn client_metadata.turn_id does not replace the cache key or stream.
        // Never overwrite an explicit session, including an explicit clear.
        for key in [
            "stream_id",
            "prompt_cache_key",
            "session_id",
            "thread_id",
            "conversation_id",
        ] {
            if !body.contains_key(key)
                && let Some(v) = fields.get(key)
            {
                body.insert(key.into(), v.clone());
            }
        }
    }
    if ws_frame_body_session_id(body).is_none() {
        if let Some(sf) = fields {
            for &key in WS_CALLER_SESSION_BODY_KEYS {
                if !body.contains_key(key) {
                    if let Some(v) = sf.get(key) {
                        body.insert(key.to_owned(), v.clone());
                    }
                }
            }
            if ws_frame_body_session_id(body).is_none() {
                if let Some(snap_meta) = sf
                    .get("client_metadata")
                    .and_then(serde_json::Value::as_object)
                {
                    let mut merged_meta = snap_meta.clone();
                    if let Some(existing) = body
                        .get("client_metadata")
                        .and_then(serde_json::Value::as_object)
                    {
                        for (k, v) in existing {
                            merged_meta.insert(k.clone(), v.clone());
                        }
                    }
                    body.insert(
                        "client_metadata".to_owned(),
                        serde_json::Value::Object(merged_meta),
                    );
                }
            }
        }
    }
}

// Keep the authenticated session and only the defaults needed by a
// self-contained transcript. Tool definitions belong to the new input.
fn restore_compaction_defaults(
    body: &mut serde_json::Map<String, serde_json::Value>,
    session: Option<&serde_json::Map<String, serde_json::Value>>,
    defaults: Option<&serde_json::Map<String, serde_json::Value>>,
    siwc: bool,
) {
    restore_session_fields(body, session, siwc);
    if let Some(defaults) = defaults {
        for key in ["model", "instructions"] {
            if !body.contains_key(key)
                && let Some(value) = defaults.get(key)
            {
                body.insert(key.into(), value.clone());
            }
        }
    }
}

// A native checkpoint replaces history only when its ciphertext matches.
fn compacted_context(items: &[serde_json::Value]) -> Option<[u8; 32]> {
    use gateway_proto::wire::openai_responses::is_compaction_block_type;
    use sha2::{Digest, Sha256};
    let item = items
        .iter()
        .rev()
        .find(|item| item["type"].as_str().is_some_and(is_compaction_block_type))?;
    let content = item["encrypted_content"]
        .as_str()
        .filter(|s| !s.is_empty())?;
    Some(Sha256::digest(content.as_bytes()).into())
}

fn replaces_compaction(
    body: &serde_json::Map<String, serde_json::Value>,
    expected: Option<[u8; 32]>,
) -> bool {
    expected.is_some()
        && body
            .get("input")
            .and_then(serde_json::Value::as_array)
            .and_then(|items| compacted_context(items))
            == expected
}

fn restore_defaults(
    body: &mut serde_json::Map<String, serde_json::Value>,
    defaults: Option<&serde_json::Map<String, serde_json::Value>>,
    inherit_instructions: bool,
) {
    if let Some(defaults) = defaults {
        for &key in WS_INHERITED_RESPONSE_CONFIG_KEYS {
            if (key != "instructions" || inherit_instructions)
                && !body.contains_key(key)
                && let Some(value) = defaults.get(key)
            {
                body.insert(key.to_owned(), value.clone());
            }
        }
    }
}

fn is_configuration(item: &serde_json::Value) -> bool {
    matches!(
        item["type"].as_str(),
        Some("additional_tools" | "configuration_update")
    )
}

fn expand_ws_previous_response(
    body: &mut serde_json::Map<String, serde_json::Value>,
    snapshot: &WsReplaySnapshot,
    mut expanded: Vec<serde_json::Value>,
    inherit_instructions: bool,
) -> Result<(), serde_json::Value> {
    body.remove("previous_response_id");
    restore_session_fields(
        body,
        snapshot.session_fields.as_ref(),
        snapshot.metadata.siwc,
    );
    restore_defaults(
        body,
        snapshot.request_defaults.as_ref(),
        inherit_instructions,
    );
    let mut delta = match body.remove("input") {
        Some(serde_json::Value::Array(items)) => items,
        value => normalize_ws_responses_input(value.as_ref()).into_owned(),
    };
    if snapshot.metadata.siwc {
        if let Some(summary) =
            compacted_context(&snapshot.output).filter(|_| !snapshot.local_interrupt)
        {
            if compacted_context(&delta) == Some(summary) {
                body.insert("input".into(), serde_json::Value::Array(delta));
                return Ok(());
            }
            expanded.retain(is_configuration);
        } else if !expanded.is_empty()
            && delta.starts_with(&expanded)
            && (snapshot.local_interrupt || delta[expanded.len()..].starts_with(&snapshot.output))
        {
            // The caller has supplied the original input, possibly followed by
            // the completed output. Never prepend either part twice.
            delta.drain(..expanded.len());
            if !snapshot.local_interrupt && delta.starts_with(&snapshot.output) {
                delta.drain(..snapshot.output.len());
            }
        }
        expanded.retain(|item| item["type"] != "compaction_trigger");
        append_siwc_output(
            &mut expanded,
            &snapshot.output,
            &delta,
            snapshot.local_interrupt,
        )?;
    } else {
        expanded.extend(snapshot.output.iter().cloned());
    }
    expanded.append(&mut delta);
    body.insert("input".to_owned(), serde_json::Value::Array(expanded));
    Ok(())
}

// Pair only calls completed on this connection. The client can return a
// subset of parallel results or include the call itself in a full resend.
fn append_siwc_output(
    history: &mut Vec<serde_json::Value>,
    completed: &[serde_json::Value],
    delta: &[serde_json::Value],
    interrupted: bool,
) -> Result<(), serde_json::Value> {
    fn key(item: &serde_json::Value, output: bool) -> Option<(bool, &str)> {
        let custom = match (item["type"].as_str()?, output) {
            ("function_call_output", true) | ("function_call", false) => false,
            ("custom_tool_call_output", true) | ("custom_tool_call", false) => true,
            _ => return None,
        };
        let id = item["call_id"].as_str()?;
        (!id.trim().is_empty()).then_some((custom, id))
    }
    let mut wanted = std::collections::HashSet::new();
    for k in delta.iter().filter_map(|v| key(v, true)) {
        if !wanted.insert(k) {
            return Err(ws_previous_not_found());
        }
    }
    for k in history.iter().chain(delta).filter_map(|v| key(v, false)) {
        wanted.remove(&k);
    }
    let mut additions = Vec::new();
    for item in completed {
        if matches!(
            item["type"].as_str(),
            Some("function_call" | "custom_tool_call")
        ) {
            if !key(item, false).is_some_and(|k| wanted.remove(&k)) {
                continue;
            }
        } else if interrupted {
            continue;
        }
        additions.push(item.clone());
    }
    if !wanted.is_empty() {
        return Err(ws_previous_not_found());
    }
    history.extend(additions);
    Ok(())
}

#[test]
fn siwc_pairs_only_matching_calls_and_never_replays_partial_text() {
    let calls = json!([{"type":"function_call","call_id":"f"},{"type":"custom_tool_call","call_id":"c"},{"type":"message"},{"type":"function_call","call_id":"f"}]);
    let delta = json!([{"type":"function_call_output","call_id":"f"},{"type":"function_call_output","call_id":"c"}]);
    let mut history = vec![];
    let output = calls.as_array().unwrap();
    let results = delta.as_array().unwrap();
    assert!(append_siwc_output(&mut history, output, results, true).is_err());
    assert!(history.is_empty());
    for _ in 0..2 {
        append_siwc_output(&mut history, output, &results[..1], true).unwrap();
    }
    assert_eq!(history, vec![calls[0].clone()]);
    history.clear();
    append_siwc_output(&mut history, output, &results[..1], false).unwrap();
    assert_eq!(history, vec![calls[0].clone(), calls[2].clone()]);
}

#[test]
fn siwc_interrupt_retains_packed_history_and_rejects_dead_socket() {
    let mut replay = WsConnectionReplay::new(4, 1024);
    let meta = gateway_upstream::ResponseMetadata {
        siwc: true,
        ..Default::default()
    };
    let first = json!({"type":"message","role":"user","content":"a".repeat(12*1024)});
    replay.remember(
        "packed",
        json!([first]),
        vec![json!({"type":"message","role":"assistant","content":"partial"})],
        None,
        None,
        None,
        false,
        meta.clone(),
    );
    replay.mark_local_interrupt("packed");
    let next = json!({"type":"message","role":"user","content":"next"});
    for input in [json!("next"), json!([first, next])] {
        let mut body = json!({"previous_response_id":"resp_packed","input":input});
        assert!(replay.expanded_size_hint(body.as_object().unwrap(), WsTurnKind::Standard) > 1024);
        replay
            .apply_to_turn(body.as_object_mut().unwrap(), WsTurnKind::Standard, |_| {
                Ok(())
            })
            .unwrap();
        assert_eq!(body["input"], json!([first, next]));
    }
    replay.remember_global("lost".into(), meta.clone(), None, None, &[]);
    replay.mark_local_interrupt("lost");
    let mut body = json!({"input":"next"});
    assert!(
        replay
            .restore_live_parent(
                "resp_lost",
                &meta,
                body.as_object_mut().unwrap(),
                WsTurnKind::Standard
            )
            .is_err()
    );
}

fn estimate_ws_json_bytes(val: &serde_json::Value) -> usize {
    match val {
        serde_json::Value::Null | serde_json::Value::Bool(_) | serde_json::Value::Number(_) => 8,
        serde_json::Value::String(s) => s.len().saturating_add(2),
        serde_json::Value::Array(items) => items
            .iter()
            .map(estimate_ws_json_bytes)
            .fold(2usize, usize::saturating_add),
        serde_json::Value::Object(map) => map
            .iter()
            .map(|(k, v)| {
                k.len()
                    .saturating_add(4)
                    .saturating_add(estimate_ws_json_bytes(v))
            })
            .fold(2usize, usize::saturating_add),
    }
}

fn estimate_ws_map_bytes(map: Option<&serde_json::Map<String, serde_json::Value>>) -> usize {
    map.map(|m| {
        m.iter()
            .map(|(k, v)| {
                k.len()
                    .saturating_add(4)
                    .saturating_add(estimate_ws_json_bytes(v))
            })
            .fold(2usize, usize::saturating_add)
    })
    .unwrap_or(0)
}

fn ws_input_contains_prior_assistant_turn(items: &[serde_json::Value]) -> bool {
    items.iter().any(|item| {
        if item
            .get("role")
            .and_then(serde_json::Value::as_str)
            .is_some_and(|r| r.eq_ignore_ascii_case("assistant"))
        {
            return true;
        }
        matches!(
            item.get("type").and_then(serde_json::Value::as_str),
            Some(
                "function_call"
                    | "custom_tool_call"
                    | "tool_search_call"
                    | "reasoning"
                    | "compaction"
                    | "compaction_summary"
                    | "compactionSummary"
            )
        )
    })
}

struct GlobalParent {
    id: String,
    metadata: gateway_upstream::ResponseMetadata,
    session_fields: Option<serde_json::Map<String, serde_json::Value>>,
    request_defaults: Option<serde_json::Map<String, serde_json::Value>>,
    compaction: Option<[u8; 32]>,
    interrupted: bool,
}

#[derive(Clone, Copy)]
pub(super) struct CodexWindow {
    thread: uuid::Uuid,
    number: u64,
}

impl CodexWindow {
    pub(super) fn from_frame(body: &serde_json::Map<String, serde_json::Value>) -> Option<Self> {
        let meta = body.get("client_metadata")?;
        let (thread, number) = meta.get("x-codex-window-id")?.as_str()?.rsplit_once(':')?;
        if meta.get("thread_id")?.as_str()? != thread || !number.bytes().all(|c| c.is_ascii_digit())
        {
            return None;
        }
        Some(Self {
            thread: thread.parse().ok()?,
            number: number.parse().ok()?,
        })
    }
}

pub(crate) struct WsConnectionReplay {
    max_items: usize,
    max_bytes: usize,
    items: HashMap<String, WsReplaySnapshot>,
    order: VecDeque<String>,
    latest_global: Option<GlobalParent>,
    pub(super) last_codex_window: Option<CodexWindow>,
    total_bytes: usize,
}

impl WsConnectionReplay {
    pub(crate) fn new(max_items: usize, max_bytes: usize) -> Self {
        Self {
            max_items,
            max_bytes,
            items: HashMap::new(),
            order: VecDeque::new(),
            latest_global: None,
            last_codex_window: None,
            total_bytes: 0,
        }
    }

    pub(super) fn mark_local_interrupt(&mut self, id: &str) {
        let wire = gateway_proto::wire::openai_responses::responses_wire_id(id);
        if let Some(snapshot) = self.items.get_mut(&wire) {
            snapshot.local_interrupt = true;
        }
        // A cancelled generation does not leave a resumable upstream socket.
        // Never send its ID if we could not retain a complete local transcript.
        if let Some(parent) = self
            .latest_global
            .as_mut()
            .filter(|p| p.metadata.siwc && p.id == wire)
        {
            parent.interrupted = true;
        }
    }

    // A missing count means we only retained a live parent ID.
    pub(super) fn prior_items(&self) -> Option<usize> {
        if self.latest_global.is_some() {
            return None;
        }
        Some(self.latest().map_or(0, |snap| {
            let inputs = match &snap.input {
                ReplayInput::Plain(v) => match v {
                    serde_json::Value::Array(items) => items.len(),
                    serde_json::Value::String(text) if !text.is_empty() => 1,
                    _ => 0,
                },
                ReplayInput::Packed(p) => p.items,
            };
            inputs.saturating_add(snap.output.len())
        }))
    }

    pub(super) fn expanded_size_hint(
        &self,
        body: &serde_json::Map<String, serde_json::Value>,
        kind: WsTurnKind,
    ) -> usize {
        if kind == WsTurnKind::LocalCompaction {
            return 0;
        }
        if !body.contains_key("previous_response_id")
            && (kind == WsTurnKind::Warmup
                || body
                    .get("input")
                    .and_then(serde_json::Value::as_array)
                    .is_some_and(|items| ws_input_contains_prior_assistant_turn(items)))
        {
            return 0;
        }
        let snap = match body.get("previous_response_id") {
            Some(v) => v.as_str().and_then(|id| self.resolve_explicit(id).ok()),
            None => self.latest(),
        };
        match snap {
            Some(WsReplaySnapshot {
                input: ReplayInput::Packed(p),
                bytes,
                ..
            }) => p
                .expanded
                .saturating_add(bytes.saturating_sub(p.bytes.len())),
            Some(snap) => snap.bytes,
            None => 0,
        }
    }

    fn forget(&mut self, id: &str) {
        if let Some(prev) = self.items.remove(id) {
            self.total_bytes = self.total_bytes.saturating_sub(prev.bytes);
            if let Some(pos) = self.order.iter().position(|x| x == id) {
                self.order.remove(pos);
            }
        }
    }

    fn evict(&mut self) {
        // Keep at least the latest snapshot so one large turn cannot evict itself and break previous_response_id.
        while self.order.len() > 1
            && (self.order.len() > self.max_items || self.total_bytes > self.max_bytes)
        {
            if let Some(oldest) = self.order.pop_front() {
                if let Some(prev) = self.items.remove(&oldest) {
                    self.total_bytes = self.total_bytes.saturating_sub(prev.bytes);
                }
            }
        }
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "WS replay snapshot records turn id, input, output, session fields, defaults, chain id, and warmup flag"
    )]
    pub(crate) fn remember(
        &mut self,
        id: impl Into<String>,
        input: serde_json::Value,
        output: Vec<serde_json::Value>,
        session_fields: Option<serde_json::Map<String, serde_json::Value>>,
        request_defaults: Option<serde_json::Map<String, serde_json::Value>>,
        ws_chain_session_id: Option<String>,
        is_warmup: bool,
        metadata: gateway_upstream::ResponseMetadata,
    ) {
        let mut id = id.into();
        if metadata.siwc {
            id = gateway_proto::wire::openai_responses::responses_wire_id(&id);
        }
        if id.is_empty() {
            return;
        }
        self.forget(&id);
        let fixed_bytes = id
            .len()
            .saturating_add(
                output
                    .iter()
                    .map(estimate_ws_json_bytes)
                    .fold(2usize, usize::saturating_add),
            )
            .saturating_add(estimate_ws_map_bytes(session_fields.as_ref()))
            .saturating_add(estimate_ws_map_bytes(request_defaults.as_ref()))
            .saturating_add(ws_chain_session_id.as_ref().map_or(0, String::len))
            .saturating_add(64);
        // A completed checkpoint supersedes the transcript even when the latter
        // cannot be packed. Keep configuration and any output after the summary.
        let mut input = match input {
            serde_json::Value::String(text)
                if metadata.siwc && text.len() >= RESPONSES_WS_REPLAY_MAX_BYTES =>
            {
                json!([{"type":"message","role":"user","content":text}])
            }
            other => other,
        };
        if metadata.siwc
            && compacted_context(&output).is_some()
            && let Some(items) = input.as_array_mut()
        {
            items.retain(is_configuration);
        }
        let input_bytes = estimate_ws_json_bytes(&input);
        let mut entry_bytes = fixed_bytes.saturating_add(input_bytes);
        let input = if metadata.siwc && !is_warmup && entry_bytes > self.max_bytes {
            let packed = (input_bytes <= MAX_SIWC_REPLAY_INPUT)
                .then(|| ReplayInput::pack(&input, self.max_bytes, fixed_bytes))
                .flatten();
            let Some(packed) = packed else {
                // No partial snapshot. Only the authenticated live socket can
                // continue with a delta when the entire input cannot fit.
                self.remember_global(id, metadata, session_fields, request_defaults, &output);
                return;
            };
            entry_bytes = fixed_bytes + packed.bytes.len();
            ReplayInput::Packed(packed)
        } else {
            ReplayInput::Plain(input)
        };
        if metadata.siwc {
            tracing::debug!(
                stage = "snapshot",
                mode = if matches!(&input, ReplayInput::Packed(_)) {
                    "packed"
                } else {
                    "plain"
                },
                bytes = entry_bytes,
                "SIWC replay"
            );
        }
        let plain = if matches!(input, ReplayInput::Plain(_)) {
            let budget = History::new();
            if !budget.reserve(entry_bytes) {
                self.remember_global(id, metadata, session_fields, request_defaults, &output);
                return;
            }
            Some(budget)
        } else {
            None
        };
        let snap = WsReplaySnapshot {
            metadata,
            _plain: plain,
            input,
            output,
            session_fields,
            request_defaults,
            ws_chain_session_id,
            is_warmup,
            local_interrupt: false,
            bytes: entry_bytes,
        };
        self.items.insert(id.clone(), snap);
        self.order.push_back(id);
        self.latest_global = None;
        self.total_bytes = self.total_bytes.saturating_add(entry_bytes);
        self.evict();
    }

    pub(super) fn contains(&self, id: &str) -> bool {
        self.resolve_explicit(id).is_ok()
    }

    pub(crate) fn resolve_explicit(
        &self,
        previous_id: &str,
    ) -> Result<&WsReplaySnapshot, serde_json::Value> {
        self.items
            .get(previous_id)
            .or_else(|| {
                self.items
                    .get(&gateway_proto::wire::openai_responses::responses_wire_id(
                        previous_id,
                    ))
                    .filter(|s| s.metadata.siwc)
            })
            .ok_or_else(ws_previous_not_found)
    }

    pub(super) fn remember_global(
        &mut self,
        id: String,
        metadata: gateway_upstream::ResponseMetadata,
        session_fields: Option<serde_json::Map<String, serde_json::Value>>,
        request_defaults: Option<serde_json::Map<String, serde_json::Value>>,
        output: &[serde_json::Value],
    ) {
        let id = if metadata.siwc {
            tracing::debug!(stage = "snapshot", mode = "live", "SIWC replay");
            gateway_proto::wire::openai_responses::responses_wire_id(&id)
        } else {
            id
        };
        self.forget(&id);
        self.latest_global = Some(GlobalParent {
            id,
            interrupted: false,
            request_defaults: request_defaults
                .filter(|d| metadata.siwc && estimate_ws_map_bytes(Some(d)) <= 1024 * 1024),
            session_fields: session_fields
                .filter(|sf| metadata.siwc && estimate_ws_map_bytes(Some(sf)) <= 64 * 1024),
            compaction: if metadata.siwc {
                compacted_context(output)
            } else {
                None
            },
            metadata,
        });
    }

    pub(super) fn live_parent(
        &self,
        id: &str,
    ) -> Option<(&str, &gateway_upstream::ResponseMetadata)> {
        let p = self.latest_global.as_ref()?;
        (p.metadata.siwc && p.id == gateway_proto::wire::openai_responses::responses_wire_id(id))
            .then_some((&p.id, &p.metadata))
    }

    pub(super) fn restore_live_parent(
        &self,
        id: &str,
        meta: &gateway_upstream::ResponseMetadata,
        body: &mut serde_json::Map<String, serde_json::Value>,
        kind: WsTurnKind,
    ) -> Result<bool, serde_json::Value> {
        let parent = self
            .latest_global
            .as_ref()
            .filter(|p| p.id == id && p.metadata == *meta)
            .ok_or_else(ws_previous_not_found)?;
        // The replacement is self-contained even if a cancelled live
        // parent can no longer accept a delta.
        if kind == WsTurnKind::LocalCompaction {
            restore_compaction_defaults(
                body,
                parent.session_fields.as_ref(),
                parent.request_defaults.as_ref(),
                meta.siwc,
            );
            return Ok(false);
        }
        if parent.interrupted {
            return Err(ws_previous_not_found());
        }
        restore_session_fields(body, parent.session_fields.as_ref(), true);
        let implicit = !body.contains_key("previous_response_id");
        restore_defaults(body, parent.request_defaults.as_ref(), implicit);
        if replaces_compaction(body, parent.compaction) {
            body.remove("previous_response_id");
            return Ok(false);
        }
        Ok(true)
    }

    /// Codex may summarize on another socket; a window change alone must not drop tool results or deltas.
    pub(super) fn is_codex_replacement(
        &self,
        body: &serde_json::Map<String, serde_json::Value>,
    ) -> bool {
        let Some(previous) = self.last_codex_window else {
            return false;
        };
        let Some(current) = CodexWindow::from_frame(body) else {
            return false;
        };
        if current.thread != previous.thread || current.number <= previous.number {
            return false;
        }
        let Some(items) = body.get("input").and_then(serde_json::Value::as_array) else {
            return false;
        };
        let mut developer = false;
        let mut user = false;
        for item in items {
            match (item["type"].as_str(), item["role"].as_str()) {
                (Some("additional_tools"), Some("developer")) => {}
                (Some("message"), Some("developer")) => developer = true,
                (Some("message"), Some("user")) => user = true,
                _ => return false,
            }
        }
        developer && user
    }

    pub(super) fn implicit_global(
        &self,
        body: &serde_json::Map<String, serde_json::Value>,
        is_warmup: bool,
    ) -> Option<(&str, &gateway_upstream::ResponseMetadata)> {
        let parent = self.latest_global.as_ref()?;
        if is_warmup
            || body.contains_key("previous_response_id")
            || (!replaces_compaction(body, parent.compaction)
                && ws_input_contains_prior_assistant_turn(&normalize_ws_responses_input(
                    body.get("input"),
                )))
        {
            return None;
        }
        Some((&parent.id, &parent.metadata))
    }

    pub(crate) fn latest(&self) -> Option<&WsReplaySnapshot> {
        if self.latest_global.is_some() {
            return None;
        }
        self.items.get(self.order.back()?)
    }

    /// Expands `body` using either explicit `previous_response_id` (400 if unknown on this
    /// connection) or implicit connection-level chaining when omitted and `body.input` does not
    /// already contain the prior history prefix.
    pub(super) fn apply_to_turn(
        &self,
        body: &mut serde_json::Map<String, serde_json::Value>,
        kind: WsTurnKind,
        authorize: impl FnOnce(&gateway_upstream::ResponseMetadata) -> Result<(), serde_json::Value>,
    ) -> Result<Option<String>, serde_json::Value> {
        let explicit_prev_key = body.contains_key("previous_response_id");
        let explicit_prev_id = body
            .get("previous_response_id")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        if let Some(prev_id) = explicit_prev_id {
            let snap = self.resolve_explicit(&prev_id)?;
            authorize(&snap.metadata)?;
            let chain_sid = snap.ws_chain_session_id.clone();
            expand_ws_previous_response(body, snap, snap.input.items()?, snap.is_warmup)?;
            return Ok(chain_sid);
        }
        if !explicit_prev_key && kind != WsTurnKind::Warmup {
            if let Some(last_snap) = self.latest() {
                if kind == WsTurnKind::LocalCompaction {
                    authorize(&last_snap.metadata)?;
                    restore_compaction_defaults(
                        body,
                        last_snap.session_fields.as_ref(),
                        last_snap.request_defaults.as_ref(),
                        last_snap.metadata.siwc,
                    );
                    return Ok(last_snap.ws_chain_session_id.clone());
                }
                let incoming_input = normalize_ws_responses_input(body.get("input"));
                // Codex resends a replacement history after remote compaction. Prepending
                // the prior snapshot would replay compaction_trigger and duplicate the summary.
                if replaces_compaction(body, compacted_context(&last_snap.output)) {
                    authorize(&last_snap.metadata)?;
                    restore_session_fields(
                        body,
                        last_snap.session_fields.as_ref(),
                        last_snap.metadata.siwc,
                    );
                    restore_defaults(body, last_snap.request_defaults.as_ref(), true);
                    return Ok(last_snap.ws_chain_session_id.clone());
                }
                if ws_input_contains_prior_assistant_turn(&incoming_input) {
                    return Ok(None);
                }
                let prev_input = last_snap.input.items()?;
                let already_full = !prev_input.is_empty()
                    && incoming_input.len()
                        >= prev_input.len().saturating_add(last_snap.output.len())
                    && incoming_input.starts_with(&prev_input);
                if !already_full {
                    authorize(&last_snap.metadata)?;
                    let chain_sid = last_snap.ws_chain_session_id.clone();
                    if !self.is_codex_replacement(body) {
                        expand_ws_previous_response(body, last_snap, prev_input, true)?;
                    }
                    return Ok(chain_sid);
                }
            }
        }
        Ok(None)
    }
}

#[test]
fn siwc_packed_history_and_compaction_are_complete_and_bounded() {
    let mut replay = WsConnectionReplay::new(4, 1024);
    let metadata = gateway_upstream::ResponseMetadata {
        siwc: true,
        ..Default::default()
    };
    let original = json!([{"type":"message","role":"user","content":"abc".repeat(4096)}]);
    let call = json!({"type":"function_call","call_id":"f","arguments":"{}","name":"read"});
    replay.remember(
        "resp_big",
        original.clone(),
        vec![call.clone()],
        None,
        None,
        None,
        false,
        metadata.clone(),
    );
    assert!(matches!(
        replay.latest().unwrap().input,
        ReplayInput::Packed(_)
    ));
    assert!(replay.total_bytes <= 1024);
    let mut delta = json!({"previous_response_id":"resp_big", "input":[{"type":"function_call_output","call_id":"f","output":"ok"}]});
    let before = delta.clone();
    assert!(
        replay
            .apply_to_turn(delta.as_object_mut().unwrap(), WsTurnKind::Standard, |_| {
                Err(ws_previous_not_found())
            })
            .is_err()
    );
    assert_eq!(delta, before);
    replay
        .apply_to_turn(delta.as_object_mut().unwrap(), WsTurnKind::Standard, |_| {
            Ok(())
        })
        .unwrap();
    assert_eq!(
        delta["input"],
        json!([original[0], call, before["input"][0]])
    );
    assert!(delta.get("previous_response_id").is_none());
    let summary = json!({"type":"compaction","encrypted_content":"opaque"});
    replay.remember(
        "resp_summary",
        json!([original[0],{"type":"compaction_trigger"}]),
        vec![summary.clone()],
        None,
        None,
        None,
        false,
        metadata,
    );
    let next = json!({"type":"message","role":"user","content":"next"});
    for items in [json!([next]), json!([summary, next])] {
        let mut body = json!({"previous_response_id":"resp_summary", "input":items});
        replay
            .apply_to_turn(body.as_object_mut().unwrap(), WsTurnKind::Standard, |_| {
                Ok(())
            })
            .unwrap();
        assert_eq!(body["input"], json!([summary, next]));
    }
    assert!(ReplayInput::pack(&original, 4, 0).is_none());
    let mut full = json!({"input":[{"role":"assistant","content":"already here"},{"role":"user","content":"again"}]});
    let before = full.clone();
    assert_eq!(
        replay.expanded_size_hint(full.as_object().unwrap(), WsTurnKind::Standard),
        0
    );
    replay
        .apply_to_turn(full.as_object_mut().unwrap(), WsTurnKind::Standard, |_| {
            panic!("full resend must not read the previous turn")
        })
        .unwrap();
    assert_eq!(full, before);
    assert!(
        ReplayInput::Packed(std::sync::Arc::new(PackedInput {
            bytes: vec![0; 5].into(),
            expanded: 5,
            items: 0,
            _budget: History::new()
        }))
        .items()
        .is_err()
    );
}

#[test]
#[ignore = "isolated memory check with a large synthetic transcript"]
fn siwc_large_turn_memory_check() {
    use gateway_proto::wire::{InboundParser, openai_responses::OpenAiResponsesWireParser};
    let mut replay =
        WsConnectionReplay::new(RESPONSES_WS_REPLAY_MAX_ITEMS, RESPONSES_WS_REPLAY_MAX_BYTES);
    let meta = gateway_upstream::ResponseMetadata {
        siwc: true,
        ..Default::default()
    };
    // Exercise both the spillover path and a near-limit expanded input.
    let mut data = String::with_capacity(255 * 1024 * 1024);
    for _ in 0..(24 * 1024 * 1024 / 32) {
        use std::fmt::Write;
        write!(&mut data, "{}", uuid::Uuid::new_v4().simple()).unwrap();
    }
    data.extend(std::iter::repeat_n('x', 231 * 1024 * 1024));
    let mut item = json!({"type":"message","role":"user"});
    item["content"] = serde_json::Value::String(data);
    replay.remember(
        "packed",
        serde_json::Value::Array(vec![item]),
        vec![],
        None,
        None,
        None,
        false,
        meta,
    );
    assert!(replay.total_bytes > RESPONSES_WS_REPLAY_MAX_BYTES);
    replay.mark_local_interrupt("packed");
    let mut body =
        json!({"previous_response_id":"packed","model":"test","input":"next","stream":true});
    replay
        .apply_to_turn(body.as_object_mut().unwrap(), WsTurnKind::Standard, |_| {
            Ok(())
        })
        .unwrap();
    let raw = serde_json::to_vec(&body).unwrap();
    assert!(raw.len() > 255 * 1024 * 1024 && raw.len() < 256 * 1024 * 1024);
    let parsed = OpenAiResponsesWireParser
        .parse(&raw, &http::HeaderMap::new())
        .unwrap();
    std::hint::black_box((body, parsed));
}

pub(super) fn ws_previous_not_found() -> serde_json::Value {
    ws_error_frame_value(
        400,
        "invalid_request_error",
        "previous_response_not_found",
        "Cannot resume previous_response_id; resend the full input history without it",
        None,
        None,
        None,
    )
}

#[derive(Default)]
pub(super) struct WsTurnObserver {
    pub(super) response_id: Option<String>,
    done_items_by_index: BTreeMap<usize, serde_json::Value>,
    done_items_unindexed: Vec<serde_json::Value>,
    terminal_output: Option<Vec<serde_json::Value>>,
    fallback_output: Option<Vec<serde_json::Value>>,
    observed_usage: Option<serde_json::Value>,
    pub(super) terminal: Option<&'static str>,
    incomplete_reason: Option<String>,
}

impl WsTurnObserver {
    pub(super) fn observe_frame_str(&mut self, frame: &str) {
        if !frame.contains("response.created")
            && !frame.contains("response.completed")
            && !frame.contains("response.done")
            && !frame.contains("response.incomplete")
            && !frame.contains("response.failed")
            && !frame.contains("response.output_item.done")
            && !frame.contains("\"usage\"")
            && !frame.contains("\"type\":\"error\"")
            && !frame.contains("\"type\": \"error\"")
        {
            return;
        }
        let Ok(parsed) = serde_json::from_str::<serde_json::Value>(frame) else {
            return;
        };
        let Some(obj) = parsed.as_object() else {
            return;
        };
        let ty = obj
            .get("type")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("");
        if let Some(id) = obj
            .get("response")
            .and_then(|r| r.get("id"))
            .and_then(serde_json::Value::as_str)
            .filter(|s| !s.is_empty())
        {
            self.response_id = Some(id.to_owned());
        }
        if let Some(usage) = obj
            .get("response")
            .and_then(|r| r.get("usage"))
            .or_else(|| obj.get("usage"))
            .filter(|u| u.is_object())
        {
            self.observed_usage = Some(usage.clone());
        }
        if ty == "response.output_item.done" {
            if let Some(item) = obj.get("item").filter(|v| v.is_object()) {
                if let Some(idx) = obj.get("output_index").and_then(serde_json::Value::as_u64) {
                    self.done_items_by_index.insert(idx as usize, item.clone());
                } else {
                    self.done_items_unindexed.push(item.clone());
                }
            }
        }
        if let Some(out) = obj
            .get("response")
            .and_then(|r| r.get("output"))
            .and_then(serde_json::Value::as_array)
        {
            if matches!(
                ty,
                "response.completed" | "response.done" | "response.incomplete" | "response.failed"
            ) {
                self.terminal_output = Some(out.clone());
            } else if !matches!(ty, "response.created" | "response.in_progress") && !out.is_empty()
            {
                self.fallback_output = Some(out.clone());
            }
        }
        match ty {
            "response.completed" | "response.done" => self.terminal = Some("completed"),
            "response.failed" => self.terminal = Some("failed"),
            "response.incomplete" => {
                self.terminal = Some("incomplete");
                self.incomplete_reason = obj
                    .get("response")
                    .and_then(|r| r.get("incomplete_details"))
                    .and_then(|d| d.get("reason"))
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_owned);
            }
            "error" => self.terminal = Some("error"),
            _ => {}
        }
    }

    pub(super) fn resolved_output(&self) -> Vec<serde_json::Value> {
        let mut streamed: Vec<serde_json::Value> =
            self.done_items_by_index.values().cloned().collect();
        streamed.extend(self.done_items_unindexed.iter().cloned());
        if let Some(ref term) = self.terminal_output {
            if term.len() >= streamed.len() && !term.is_empty() {
                return term.clone();
            }
        }
        if !streamed.is_empty() {
            return streamed;
        }
        if let Some(ref fb) = self.fallback_output {
            if !fb.is_empty() {
                return fb.clone();
            }
        }
        Vec::new()
    }

    pub(super) fn local_siwc_interrupt(&mut self) -> Option<String> {
        let id = self.response_id.as_deref()?;
        if id.is_empty() || self.terminal.is_some() {
            return None;
        }
        self.terminal = Some("incomplete");
        self.incomplete_reason = Some("interrupted".to_owned());
        Some(
            json!({"type":"response.incomplete","response":{"id":id,"object":"response",
            "status":"incomplete","incomplete_details":{"reason":"interrupted"},"output":[]}})
            .to_string(),
        )
    }

    pub(super) fn interrupt(&mut self) -> Option<String> {
        if self.terminal.is_some() {
            return None;
        }
        let id = self
            .response_id
            .get_or_insert_with(|| format!("resp_{}", uuid::Uuid::new_v4().simple()))
            .clone();
        self.terminal = Some("incomplete");
        self.incomplete_reason = Some("interrupted".to_owned());
        let mut response = json!({
            "object": "response",
            "id": id,
            "status": "incomplete",
            "incomplete_details": {"reason": "interrupted"},
            "output": self.resolved_output()
        });
        if let Some(usage) = &self.observed_usage {
            response["usage"] = usage.clone();
        }
        Some(
            json!({
                "type": "response.incomplete",
                "response": response
            })
            .to_string(),
        )
    }

    pub(super) fn should_remember(&self) -> bool {
        self.terminal == Some("completed")
            || (self.terminal == Some("incomplete")
                && self.incomplete_reason.as_deref() == Some("interrupted"))
    }
}

#[derive(serde::Deserialize)]
struct WsControlFramePeek<'a> {
    #[serde(rename = "type", default, borrow)]
    kind: Option<std::borrow::Cow<'a, str>>,
}

pub(crate) fn peek_ws_control_frame_kind(frame_bytes: &[u8]) -> Option<String> {
    let peek: WsControlFramePeek<'_> = serde_json::from_slice(frame_bytes).ok()?;
    match peek.kind.as_deref() {
        Some(k @ ("ping" | "response.interrupt" | "response.cancel" | "interrupt")) => {
            Some(k.to_owned())
        }
        _ => None,
    }
}
