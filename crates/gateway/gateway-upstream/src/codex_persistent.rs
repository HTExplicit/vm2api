//! SDK Persistent is a Responses work mode. Parse before admission, then
//! adapt only the selected backend's outgoing copy, never replay history.
use chrono::{DateTime, Utc};
use parking_lot::Mutex;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::VecDeque;
use std::sync::LazyLock;

const DAY: i64 = 86_400;
type Key = [u8; 32];
#[derive(Default)]
struct Deadlines(VecDeque<(Key, i64, i64)>);
impl Deadlines {
    fn resolve(&mut self, key: Key, supplied: Option<i64>, now: i64) -> i64 {
        while self.0.front().is_some_and(|entry| entry.2 <= now) {
            self.0.pop_front();
        }
        if let Some(entry) = self.0.iter_mut().find(|entry| entry.0 == key) {
            // A replayed reminder may shorten the budget, never restart it.
            if let Some(end) = supplied {
                entry.1 = entry.1.min(end);
            }
            return entry.1;
        }
        let limit = now + DAY;
        let end = supplied.map_or(limit, |s| s.min(limit));
        if self.0.len() >= 4096 {
            self.0.pop_front();
        }
        self.0.push_back((key, end, now + 2 * DAY));
        end
    }
}
static CLOCKS: LazyLock<Mutex<Deadlines>> = LazyLock::new(Default::default);

#[derive(Default, Debug)]
pub(crate) struct Settings {
    pub sdk: bool,
    pub seen: bool,
    pub unsupported: Option<String>,
    deadline: Option<i64>,
}

fn setting(v: &Value) -> Option<&Value> {
    v.pointer("/reasoning/experimental/persistent")
}
fn hosted(v: &Value) -> bool {
    v["type"] == "clock"
}
fn request(v: &Value) -> &Value {
    if v["type"] == "response.create" {
        v.get("response").unwrap_or(v)
    } else {
        v
    }
}
pub(crate) fn sdk_active(v: &Value) -> bool {
    let v = request(v);
    let mut active = setting(v).is_some();
    for item in v["input"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|x| x["type"] == "configuration_update")
    {
        if setting(item).is_some() {
            active = true;
        } else if item["reasoning"]["effort"]
            .as_str()
            .is_some_and(|s| !s.trim().is_empty())
        {
            active = false;
        }
    }
    active
}

impl Settings {
    pub fn parse(v: &Value) -> Result<Self, String> {
        let v = request(v);
        let mut cfg = Self {
            sdk: sdk_active(v),
            ..Default::default()
        };
        let mut validate = |item: &Value, prefix: &str| -> Result<(), String> {
            if let Some(s) = setting(item) {
                cfg.seen = true;
                if s["deadline"] != "24h" {
                    return Err(format!(
                        "{prefix}reasoning.experimental.persistent.deadline"
                    ));
                }
                if !item["reasoning"]["effort"].is_null() {
                    return Err(format!("{prefix}reasoning.effort"));
                }
                if !item["reasoning_effort"].is_null() {
                    return Err(format!("{prefix}reasoning_effort"));
                }
            }
            Ok(())
        };
        validate(v, "")?;
        let mut reminder = None;
        for (i, item) in v["input"].as_array().into_iter().flatten().enumerate() {
            if item["role"] == "assistant" && item["phase"] != "commentary" {
                reminder = None;
            }
            if item["type"] == "reasoning_deadline" {
                reminder = Some((i, &item["deadline"]));
            }
            if item["type"] != "configuration_update" {
                continue;
            }
            let prefix = format!("input[{i}].");
            validate(item, &prefix)?;
            let extra = item["reasoning"]
                .as_object()
                .into_iter()
                .flatten()
                .find(|(k, v)| k.as_str() != "effort" && !v.is_null());
            if let Some((key, _)) = extra {
                cfg.unsupported
                    .get_or_insert_with(|| format!("{prefix}reasoning.{key}"));
            }
            if let Some((key, _)) = item.as_object().into_iter().flatten().find(|(k, v)| {
                !matches!(k.as_str(), "type" | "id" | "status" | "reasoning") && !v.is_null()
            }) {
                cfg.unsupported
                    .get_or_insert_with(|| format!("{prefix}{key}"));
            }
        }
        if cfg.sdk {
            if !v["tools"].as_array().is_some_and(|a| a.iter().any(hosted)) {
                return Err("tools".into());
            }
            if v["previous_response_id"]
                .as_str()
                .is_some_and(|id| !id.trim().is_empty())
            {
                // WS replay expands valid parents before admission. A remaining
                // opaque ID cannot safely be used as complete SDK history.
                return Err("previous_response_id".into());
            }
            if v["generate"] != false && !v["input"].is_array() && !v["input"].is_string() {
                return Err("input".into());
            }
            if let Some((i, d)) = reminder {
                let t = d
                    .as_str()
                    .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
                    .filter(|t| t.offset().local_minus_utc() == 0)
                    .ok_or_else(|| format!("input[{i}].deadline"))?;
                cfg.deadline = Some(t.timestamp());
            }
        }
        Ok(cfg)
    }

    pub fn start(&mut self, v: &Value, scope: &Value, now: i64) {
        let v = request(v);
        if !self.sdk || v["generate"] == false {
            return;
        }
        let items = v["input"].as_array().map(Vec::as_slice).unwrap_or_default();
        let boundary = items
            .iter()
            .rposition(|i| i["role"] == "assistant" && i["phase"] != "commentary");
        let start = boundary.map_or(0, |i| i + 1);
        let user = items[start..].iter().find(|i| i["role"] == "user");
        let mut hash = Sha256::new();
        hash.update(scope.to_string());
        hash.update((start as u64).to_le_bytes());
        if let Some(i) = boundary {
            hash.update(items[i]["id"].to_string());
        }
        // Hash only the first user item of this turn. No credential, prompt,
        // assistant commentary or tool output is retained by the cache.
        if let Some(u) = user {
            hash.update(u["content"].to_string());
        } else if v["input"].is_string() {
            hash.update(v["input"].to_string());
        } else {
            hash.update(
                items
                    .get(start)
                    .map_or(&Value::Null, |v| &v["call_id"])
                    .to_string(),
            );
        }
        self.deadline = Some(
            CLOCKS
                .lock()
                .resolve(hash.finalize().into(), self.deadline, now),
        );
    }

    pub fn render_oauth(&self, body: &mut Value, messages: &Value, now: i64) {
        if !self.seen {
            return;
        }
        let translate = |item: &mut Value| {
            if setting(item).is_none() {
                return;
            }
            let reasoning = &mut item["reasoning"];
            if let Some(exp) = reasoning["experimental"].as_object_mut() {
                exp.remove("persistent");
                if exp.is_empty() {
                    reasoning.as_object_mut().unwrap().remove("experimental");
                }
            }
            reasoning["effort"] = json!("disabled");
        };
        translate(body);
        if let Some(tools) = body.get_mut("tools").and_then(Value::as_array_mut) {
            tools.retain(|t| !hosted(t));
        }
        if let Some(tools) = body
            .pointer_mut("/tool_choice/tools")
            .and_then(Value::as_array_mut)
        {
            tools.retain(|t| !hosted(t));
        }
        // An IR rebuild can omit the SDK-only experimental object. The
        // admitted mode still has to reach the OAuth kernel.
        if self.sdk
            && setting(body).is_none()
            && !body["input"].as_array().is_some_and(|items| {
                items
                    .iter()
                    .any(|i| i["type"] == "configuration_update" && setting(i).is_some())
            })
        {
            body["reasoning"]["effort"] = json!("disabled");
        }
        if hosted(&body["tool_choice"])
            || (body["tool_choice"] == "required"
                && body["tools"].as_array().is_none_or(Vec::is_empty))
            || body["tool_choice"]["tools"]
                .as_array()
                .is_some_and(Vec::is_empty)
        {
            body.as_object_mut().unwrap().remove("tool_choice");
        }
        if body["input"].is_string() {
            body["input"] = json!([{"type":"message","role":"user","content":body["input"]}]);
        }
        let warmup = body["generate"] == false;
        let Some(items) = body.get_mut("input").and_then(Value::as_array_mut) else {
            return;
        };
        items.retain(|v| {
            !matches!(
                v["type"].as_str(),
                Some("clock_call" | "clock_call_output" | "reasoning_deadline")
            )
        });
        for item in items
            .iter_mut()
            .filter(|v| v["type"] == "configuration_update")
        {
            translate(item);
        }
        let Some(end) = self.deadline.filter(|_| self.sdk && !warmup) else {
            return;
        };
        let developer = |text: String| json!({"type":"message","role":"developer","content":[{"type":"input_text","text":text}]});
        let utc = |s| {
            DateTime::<Utc>::from_timestamp(s, 0)
                .unwrap()
                .format("%Y-%m-%d %H:%M:%S UTC")
                .to_string()
        };
        let budget = &messages["persistent_turn_budget"];
        let template = budget["deadline_template"].as_str().unwrap_or_default();
        let rendered = template
            .replace("{{ deadline }}", &utc(end))
            .replace("{{deadline}}", &utc(end));
        let cutoff = if rendered == template {
            format!("{template} {}", utc(end))
        } else {
            rendered
        };
        let mode = messages["persistent_instructions"]
            .as_str()
            .unwrap_or_default()
            .replace("{{approval_request_channel}}", "")
            .replace("{{async_message_tool}}", "the progress channel");
        let timer = budget["instructions"]
            .as_str()
            .unwrap_or_default()
            .replace("clock.curr_time", "the UTC time reminder");
        let prefix = items
            .iter()
            .take_while(|i| matches!(i["role"].as_str(), Some("system" | "developer")))
            .count();
        let existing = items[..prefix].iter().any(|i| {
            i["role"] == "developer" && i["content"].to_string().contains("<persistent_mode>")
        });
        if !existing {
            items.insert(
                prefix,
                developer(format!("<persistent_mode>{mode}</persistent_mode>")),
            );
        }
        items.insert(
            prefix + usize::from(!existing),
            developer(format!(
                "<developer_instructions>{timer}</developer_instructions>\n\n{cutoff}"
            )),
        );
        items.push(developer(format!(
            "<current_time_reminder>It is {}.</current_time_reminder>",
            utc(now)
        )));
    }
}

/// SIWC accepts the SDK clock directly but not Codex configuration items.
pub(crate) fn fold_siwc(body: &mut Value) {
    let Some(items) = body.get_mut("input").and_then(Value::as_array_mut) else {
        return;
    };
    let mut effort = None;
    items.retain(|item| {
        if item["type"] != "configuration_update" {
            return true;
        }
        if let Some(s) = item["reasoning"]["effort"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            effort = Some(s.to_lowercase());
        }
        false
    });
    if let Some(s) = effort {
        if let Some(exp) = body
            .pointer_mut("/reasoning/experimental")
            .and_then(Value::as_object_mut)
        {
            exp.remove("persistent");
        }
        if matches!(s.as_str(), "off" | "none") {
            if let Some(r) = body["reasoning"].as_object_mut() {
                r.remove("effort");
            }
        } else {
            body["reasoning"]["effort"] = json!(s);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn sdk() -> Value {
        json!({"model":"sample","input":[{"role":"user","content":"start"}],
               "tools":[{"type":"clock"},{"type":"function","name":"clock"}],
               "reasoning":{"experimental":{"persistent":{"deadline":"24h"}},"effort":null,"summary":"auto"}})
    }
    fn templates() -> Value {
        json!({"persistent_instructions":"Continue","persistent_turn_budget":{"instructions":"Use time","deadline_template":"Until {{ deadline }}"}})
    }
    #[test]
    fn sdk_wire_retains_settings_for_siwc_and_translates_only_oauth() {
        use gateway_ir::{AttemptDraft, SlotContext, TargetChannel};
        use gateway_platform::{
            PlatformBuilder,
            codex_oauth::{CodexKernelEnvelopeConfig, CodexOAuthBuilder},
        };
        use gateway_proto::wire::{InboundParser, openai_responses::OpenAiResponsesWireParser};
        let mut v = sdk();
        v["model"] = json!("gpt-6.3-astra");
        v["tools"][1]["parameters"] = json!({"type":"object"});
        let req = OpenAiResponsesWireParser
            .parse(&serde_json::to_vec(&v).unwrap(), &http::HeaderMap::new())
            .unwrap();
        let draft = AttemptDraft::from_shared(std::sync::Arc::new(req));
        let ctx = SlotContext::new(TargetChannel::CodexOAuth, "mock");
        let out = CodexOAuthBuilder::new()
            .with_envelope_config(CodexKernelEnvelopeConfig {
                raw_inbound_body: Some(v.clone()),
                ..Default::default()
            })
            .fill(&draft, &ctx)
            .unwrap();
        let wire = serde_json::to_value(out.payload).unwrap();
        assert_eq!(
            wire["reasoning"]["experimental"]["persistent"]["deadline"],
            "24h"
        );
        assert!(wire["tools"].as_array().unwrap().iter().any(hosted));
        let mut config = Settings::parse(&v).unwrap();
        config.start(&v, &json!(["wire-test"]), 1000);
        let mut ordinary = wire.clone();
        config.render_oauth(&mut ordinary, &templates(), 1100);
        assert!(setting(&ordinary).is_none());
        assert_eq!(ordinary["reasoning"]["effort"], "disabled");
        assert!(
            ordinary["tools"]
                .as_array()
                .unwrap()
                .iter()
                .all(|t| !hosted(t))
        );
        assert_eq!(ordinary["tools"][0]["name"], "clock");
        let mut direct = wire.clone();
        fold_siwc(&mut direct);
        assert_eq!(direct["tools"], wire["tools"]);
        assert_eq!(direct["reasoning"], wire["reasoning"]);
    }

    #[test]
    fn sdk_deadline_is_per_turn_not_per_request() {
        let scope = json!(["sample", "test-session", "model"]);
        let mut v = sdk();
        let mut first = Settings::parse(&v).unwrap();
        first.start(&v, &scope, 1000);
        let end = first.deadline.unwrap();
        assert_eq!(end, 1000 + DAY);
        v["input"].as_array_mut().unwrap().extend([
            json!({"role":"assistant","phase":"commentary","content":"working"}),
            json!({"type":"function_call","call_id":"f","name":"clock"}),
            json!({"type":"function_call_output","call_id":"f","output":"ok"}),
            json!({"role":"user","content":"also check"}),
        ]);
        let mut next = Settings::parse(&v).unwrap();
        next.start(&v, &scope, end + 2);
        assert_eq!(next.deadline, Some(end));
        let mut body = v.clone();
        next.render_oauth(&mut body, &templates(), 1200);
        assert_eq!(body["tools"], json!([{"type":"function","name":"clock"}]));
        assert_eq!(
            body["reasoning"],
            json!({"summary":"auto","effort":"disabled"})
        );
        assert!(body.to_string().contains("1970-01-02 00:16:40 UTC"));
        assert!(body.to_string().contains("1970-01-01 00:20:00 UTC"));
        assert!(!v.to_string().contains("current_time_reminder"));
        let mut other = Settings::parse(&v).unwrap();
        other.start(&v, &json!(["other", "test-session", "model"]), end + 1);
        assert_eq!(other.deadline, Some(end + 1 + DAY));
        v["input"].as_array_mut().unwrap().extend([
            json!({"role":"assistant","phase":"final_answer","id":"m"}),
            json!({"role":"user","content":"start"}),
        ]);
        let mut next = Settings::parse(&v).unwrap();
        next.start(&v, &scope, end + 3);
        assert_eq!(next.deadline, Some(end + 3 + DAY));
    }

    #[test]
    fn sdk_validation_and_siwc_dynamic_effort_do_not_change_native_clock() {
        let mut v = sdk();
        let orig = v.clone();
        fold_siwc(&mut v);
        assert_eq!(v, orig);
        v["tools"] = json!([{"type":"function","name":"clock"}]);
        assert_eq!(Settings::parse(&v).unwrap_err(), "tools");
        v = sdk();
        v["reasoning"]["effort"] = json!("medium");
        assert_eq!(Settings::parse(&v).unwrap_err(), "reasoning.effort");
        v = sdk();
        v["reasoning"]["experimental"]["persistent"]["deadline"] = json!("2h");
        assert_eq!(
            Settings::parse(&v).unwrap_err(),
            "reasoning.experimental.persistent.deadline"
        );
        v = sdk();
        v["input"]
            .as_array_mut()
            .unwrap()
            .push(json!({"type":"configuration_update","reasoning":{"effort":"high"}}));
        assert!(!Settings::parse(&v).unwrap().sdk);
        fold_siwc(&mut v);
        assert_eq!(v["reasoning"]["effort"], "high");
        assert_eq!(v["reasoning"]["summary"], "auto");
        assert!(setting(&v).is_none());
        assert_eq!(v["input"].as_array().unwrap().len(), 1);
        v["input"] = json!([{"type":"configuration_update","reasoning":{"effort":"disabled","context":"x"}}]);
        assert_eq!(
            Settings::parse(&v).unwrap().unsupported.as_deref(),
            Some("input[0].reasoning.context")
        );
    }

    #[test]
    fn replays_can_shorten_but_never_extend_the_day() {
        let mut clocks = Deadlines::default();
        let k = [1; 32];
        assert_eq!(clocks.resolve(k, Some(10 * DAY), 100), 100 + DAY);
        assert_eq!(clocks.resolve(k, Some(2000), 200), 2000);
        assert_eq!(clocks.resolve(k, Some(9000), 300), 2000);
        assert_eq!(clocks.resolve(k, None, 3000), 2000);
    }

    #[test]
    fn explicit_utc_deadline_and_hosted_clock_history_are_consumed() {
        let mut v = sdk();
        v["input"].as_array_mut().unwrap().extend([
            json!({"type":"clock_call"}),
            json!({"type":"clock_call_output"}),
            json!({"type":"reasoning_deadline","deadline":"2027-01-02T03:04:05Z"}),
        ]);
        let mut s = Settings::parse(&v).unwrap();
        let end = s.deadline.unwrap();
        s.start(&v, &json!(["fixed-time"]), end - 7200);
        s.render_oauth(&mut v, &templates(), end - 3600);
        assert!(v.to_string().contains("2027-01-02 03:04:05 UTC"));
        assert!(!v.to_string().contains("clock_call"));
        assert!(!v.to_string().contains("reasoning_deadline"));
    }
}
