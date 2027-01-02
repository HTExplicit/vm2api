//! Apply the operator's directive to a fresh outbound payload only. The caller's
//! history stays untouched, including the history used to rebuild a failed hop.
use gateway_platform::api_direct::OpenAiApiDirectPayload;
use gateway_platform::codex_oauth::CodexOAuthPayload;
use gateway_proto::convert::InboundEndpointKind;
use serde_json::{Value, json};

pub(super) fn configured<'a>(
    routing: &'a Value,
    endpoint: &InboundEndpointKind,
) -> Option<&'a str> {
    if matches!(
        endpoint,
        InboundEndpointKind::OpenAiResponsesCompact
            | InboundEndpointKind::OpenAiResponsesInputTokens
            | InboundEndpointKind::AnthropicCountTokens
    ) {
        return None;
    }
    let prompt = routing.pointer("/compatibility/openai_system_prompt")?;
    if prompt.get("enabled") != Some(&Value::Bool(true)) {
        return None;
    }
    prompt
        .get("text")?
        .as_str()
        .filter(|s| !s.trim().is_empty())
}

fn insert(items: &mut Vec<Value>, text: &str, chat: bool) {
    let at = items
        .iter()
        .take_while(|item| {
            item["type"] == "additional_tools"
                || (matches!(item["type"].as_str(), None | Some("message"))
                    && matches!(item["role"].as_str(), Some("developer" | "system")))
        })
        .count();
    let message = if chat {
        json!({"role":"developer","content":text})
    } else {
        json!({"type":"message","role":"developer","content":[{"type":"input_text","text":text}]})
    };
    items.insert(at, message);
}

fn has_parent(id: Option<&str>) -> bool {
    id.is_some_and(|s| !s.trim().is_empty())
}

pub(super) fn codex(payload: &mut CodexOAuthPayload, text: &str) {
    if let Some(raw) = &mut payload.raw_passthrough {
        if has_parent(raw.get("previous_response_id").and_then(Value::as_str))
            || raw.get("generate") == Some(&Value::Bool(false))
        {
            return;
        }
        let input = raw.entry("input").or_insert_with(|| json!([]));
        if input.is_string() {
            let user = input.take();
            *input = json!([{"type":"message","role":"user","content":[{"type":"input_text","text":user}]}]);
        }
        if let Some(items) = input.as_array_mut() {
            insert(items, text, false);
        }
    } else {
        insert(&mut payload.input, text, false);
    }
}

pub(super) fn direct(payload: &mut OpenAiApiDirectPayload, text: &str) {
    match payload {
        OpenAiApiDirectPayload::ChatCompletions { messages, .. } => insert(messages, text, true),
        OpenAiApiDirectPayload::Responses { input, .. } => insert(input, text, false),
        OpenAiApiDirectPayload::StandardResponses(sr) => {
            if !has_parent(sr.previous_response_id.as_deref()) {
                insert(&mut sr.input, text, false);
            }
        }
    }
}

// Only debug captures pass through this function. Do not copy the full request
// on the normal dispatch path or alter the message sent to the provider.
pub(super) fn capture(mut body: Value, prompt: Option<&str>) -> Value {
    if let Some(text) = prompt {
        for field in ["input", "messages"] {
            if let Some(items) = body.get_mut(field).and_then(Value::as_array_mut) {
                for item in items {
                    if item["role"] == "developer"
                        && (item["content"].as_str() == Some(text)
                            || item.pointer("/content/0/text").and_then(Value::as_str)
                                == Some(text))
                    {
                        item["content"] = json!("[operator prompt]");
                    }
                }
            }
        }
    }
    body
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn openai_prompt_settings_and_history() {
        let mut routing =
            json!({"compatibility":{"openai_system_prompt":{"enabled":false,"text":"policy\n"}}});
        let endpoint = InboundEndpointKind::OpenAiResponsesHttp;
        assert_eq!(configured(&routing, &endpoint), None);
        routing["compatibility"]["openai_system_prompt"]["enabled"] = json!(true);
        assert_eq!(configured(&routing, &endpoint), Some("policy\n"));
        assert_eq!(
            configured(&routing, &InboundEndpointKind::OpenAiResponsesCompact),
            None
        );
        routing["compatibility"]["openai_system_prompt"]["text"] = json!("  \n");
        assert_eq!(configured(&routing, &endpoint), None);
        let mut items = vec![
            json!({"type":"additional_tools","tools":[]}),
            json!({"role":"system","content":"caller"}),
            json!({"type":"message","role":"developer","content":"caller"}),
            json!({"role":"user","content":"hello"}),
            json!({"type":"function_call_output","call_id":"c","output":"ok"}),
            json!({"role":"developer","content":"later"}),
        ];
        let original = items.clone();
        insert(&mut items, "policy\n", false);
        assert_eq!(items[3]["role"], "developer");
        assert_eq!(items[3]["content"][0]["text"], "policy\n");
        items.remove(3);
        assert_eq!(items, original);
    }

    #[test]
    fn openai_prompt_raw_and_incremental_payloads() {
        let mut payload: CodexOAuthPayload =
            serde_json::from_value(json!({"model":"gpt-test"})).unwrap();
        for raw in [
            json!({"input":"next","previous_response_id":"resp_parent"}),
            json!({"input":[],"generate":false}),
            json!({"input":"hello","instructions":"caller","prompt_cache_key":"abc"}),
        ] {
            payload.raw_passthrough = raw.as_object().cloned();
            codex(&mut payload, "operator-only");
            let sent = serde_json::to_value(&payload).unwrap();
            if raw["input"] != "hello" {
                assert_eq!(sent, raw);
                continue;
            }
            assert_eq!(sent["input"][0]["content"][0]["text"], "operator-only");
            assert_eq!(sent["input"][1]["content"][0]["text"], "hello");
            assert_eq!(sent["instructions"], "caller");
            assert_eq!(sent["prompt_cache_key"], "abc");
            assert!(
                !capture(sent, Some("operator-only"))
                    .to_string()
                    .contains("operator-only")
            );
        }
    }

    #[test]
    fn openai_prompt_direct_messages_and_responses() {
        let mut chat: OpenAiApiDirectPayload = serde_json::from_value(json!({
            "model":"gpt-test","messages":[{"role":"system","content":"first"},{"role":"user","content":"hi"}],"stream":true
        })).unwrap();
        direct(&mut chat, "operator-only");
        let sent = serde_json::to_value(chat).unwrap();
        assert_eq!(
            sent["messages"][1],
            json!({"role":"developer","content":"operator-only"})
        );
        assert!(
            !capture(sent, Some("operator-only"))
                .to_string()
                .contains("operator-only")
        );
        for parent in [None, Some("resp_parent")] {
            let mut payload = OpenAiApiDirectPayload::StandardResponses(serde_json::from_value(json!({
                "model":"gpt-test","input":[{"role":"user","content":"hi"}],"stream":true,"previous_response_id":parent
            })).unwrap());
            direct(&mut payload, "policy");
            let body = serde_json::to_value(payload).unwrap();
            assert_eq!(
                body["input"][0]["role"],
                if parent.is_some() {
                    "user"
                } else {
                    "developer"
                }
            );
        }
    }
}
