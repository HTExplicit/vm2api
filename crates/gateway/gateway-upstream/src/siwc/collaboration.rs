//! Translate the caller's local, plain-text collaboration tools as one namespace.
//! Leave protected tool schemas and all argument values untouched.
use serde_json::{Value, json};
use std::collections::BTreeSet;

const NAME: &str = "collaboration";
#[derive(Default, Clone)]
pub(super) struct Mapping {
    alias: String,
    names: BTreeSet<String>,
    flat: BTreeSet<String>,
}

fn definitions(v: &Value) -> impl Iterator<Item = &Value> {
    v["tools"].as_array().into_iter().flatten().chain(
        v["input"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|i| i["type"] == "additional_tools")
            .filter_map(|i| i["tools"].as_array())
            .flatten(),
    )
}

impl Mapping {
    pub fn from_request(v: &mut Value, inherited: Option<&Self>) -> Self {
        let mut map = inherited.cloned().unwrap_or_default();
        for ns in definitions(v) {
            if let Some(name) = ns["name"].as_str() {
                map.flat.insert(name.to_owned());
            }
            if ns["type"] != "namespace" || ns["name"] != NAME {
                continue;
            }
            for t in ns["tools"].as_array().into_iter().flatten() {
                let props = &t["parameters"]["properties"];
                // Translation renames the entire namespace. A protected definition
                // must also supersede any plain mapping inherited from a parent.
                if props
                    .as_object()
                    .is_some_and(|p| p.values().any(|arg| arg["encrypted"] == true))
                {
                    return Self::default();
                }
                if t["type"] == "function"
                    && props["message"]["type"] == "string"
                    && let Some(n @ ("spawn_agent" | "send_message" | "followup_task")) =
                        t["name"].as_str()
                {
                    map.names.insert(n.to_owned());
                }
            }
        }
        if map.names.is_empty() || map.flat.iter().map(|s| s.len() + 32).sum::<usize>() > 65536 {
            return Self::default();
        }
        let mut n = 1;
        loop {
            let alias = if n == 1 {
                "collaboration-optimize".to_owned()
            } else {
                format!("collaboration-optimize-{n}")
            };
            if !map.flat.iter().any(|name| {
                name.split('.')
                    .next()
                    .unwrap_or_default()
                    .split("__")
                    .next()
                    == Some(alias.as_str())
            }) {
                map.alias = alias;
                break;
            }
            n += 1;
        }
        map.translate(v, false, false);
        map
    }
    fn translate(&self, v: &mut Value, restore: bool, done: bool) {
        if self.alias.is_empty() {
            return;
        }
        let (from, to) = if restore {
            (self.alias.as_str(), NAME)
        } else {
            (NAME, self.alias.as_str())
        };
        let ty = v["type"].as_str().unwrap_or_default();
        if ty == "namespace" && v["name"] == from {
            v["name"] = json!(to);
            return;
        }
        if matches!(
            ty,
            "function"
                | "custom"
                | "function_call"
                | "custom_tool_call"
                | "response.function_call_arguments.done"
        ) {
            if v["namespace"] == from {
                v["namespace"] = json!(to);
            } else if (v["namespace"].is_null() || v["namespace"] == "functions")
                && let Some(name) = v["name"].as_str()
                && !self.flat.contains(name)
                && let Some(s) = name.strip_prefix(from)
                && let Some(short) = s.strip_prefix('.').or_else(|| s.strip_prefix("__"))
            {
                v["name"] = json!(short);
                v["namespace"] = json!(to);
            } else {
                return;
            }
            if restore
                && done
                && v["type"] == "function_call"
                && v.get("encrypted_function_args").is_none()
                && v["name"].as_str().is_some_and(|s| self.names.contains(s))
            {
                v["encrypted_function_args"] = json!([]);
            }
            return;
        }
        for key in ["allowed_tools", "tool_choice"] {
            if let Some(inner) = v.get_mut(key) {
                self.translate(inner, restore, false);
            }
        }
        for key in ["tools", "input", "output"] {
            if let Some(list) = v.get_mut(key).and_then(Value::as_array_mut) {
                for t in list {
                    self.translate(t, restore, key == "output");
                }
            }
        }
    }
    pub fn restore(&self, event: &mut Value) {
        if self.alias.is_empty() {
            return;
        }
        let done = event["type"] == "response.output_item.done";
        if let Some(item) = event.get_mut("item") {
            self.translate(item, true, done);
        }
        if let Some(r) = event.get_mut("response") {
            self.translate(r, true, true);
        }
        if event["type"] == "response.function_call_arguments.done" {
            self.translate(event, true, false);
        }
    }
    pub fn active(&self) -> bool {
        !self.alias.is_empty()
    }
}

#[test]
fn plain_namespace_round_trip() {
    let mut body = json!({"tools":[{"type":"namespace","name":"collaboration","tools":[{"type":"function","name":"send_message","parameters":{"properties":{"message":{"type":"string"}}}}]},{"type":"function","name":"collaboration-optimize.x"}]});
    let map = Mapping::from_request(&mut body, None);
    assert_eq!(body["tools"][0]["name"], "collaboration-optimize-2");
    let mut e = json!({"type":"response.output_item.done","item":{"type":"function_call","namespace":body["tools"][0]["name"],"name":"send_message","arguments":"{}"}});
    map.restore(&mut e);
    assert_eq!(e["item"]["namespace"], "collaboration");
    assert_eq!(e["item"]["arguments"], "{}");
    assert_eq!(e["item"]["encrypted_function_args"], json!([]));
}

#[test]
fn additional_tools_restore_only_plain_messages_across_turns() {
    for name in ["spawn_agent", "send_message", "followup_task"] {
        let mut request = json!({"input":[{"type":"additional_tools","tools":[
            {"type":"namespace","name":"collaboration","tools":[
                {"type":"function","name":name,"parameters":{"properties":{"message":{"type":"string"}}}}
            ]}
        ]}]});
        let mut protected = request.clone();
        protected["input"][0]["tools"][0]["tools"][0]["parameters"]["properties"]["message"]["encrypted"] =
            json!(true);
        let map = Mapping::from_request(&mut request, None);
        let alias = &request["input"][0]["tools"][0]["name"];
        assert_ne!(alias, "collaboration");
        let delta = Mapping::from_request(&mut json!({"input":[]}), Some(&map));
        let item = json!({"type":"function_call","namespace":alias,"name":name,
            "call_id":"c","arguments":r#"{"message":"check status"}"#});
        let mut event = json!({"type":"response.completed","response":{"output":[item]}});
        delta.restore(&mut event);
        let out = &event["response"]["output"][0];
        assert_eq!(out["namespace"], "collaboration");
        assert_eq!(out["name"], name);
        assert_eq!(out["encrypted_function_args"], json!([]));
        assert_eq!(out["arguments"], item["arguments"]);
        let mut event = json!({"type":"response.output_item.done","item":item});
        event["item"]["encrypted_function_args"] = json!(["message"]);
        map.restore(&mut event);
        assert_eq!(event["item"]["encrypted_function_args"], json!(["message"]));
        let original = protected.clone();
        assert!(!Mapping::from_request(&mut protected, Some(&map)).active());
        assert_eq!(protected, original);
    }
}
