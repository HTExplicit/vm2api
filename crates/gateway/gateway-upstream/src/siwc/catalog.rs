//! Normalize the SIWC service catalog to the persisted account format.
use serde_json::{Value, json};

fn text(v: &Value, max: usize) -> Option<&str> {
    v.as_str()
        .filter(|s| !s.trim().is_empty() && s.len() <= max)
}

fn persistent(messages: &Value) -> Option<Value> {
    let budget = &messages["persistent_turn_budget"];
    let seconds = u32::try_from(budget["budget_seconds"].as_u64()?).ok()?;
    if seconds == 0 {
        return None;
    }
    let mut timer = json!({
        "instructions":text(&budget["instructions"],65536)?,
        "deadline_template":text(&budget["deadline_template"],65536)?,
        "budget_seconds":seconds
    });
    if !budget["refresh_interval_seconds"].is_null() {
        timer["refresh_interval_seconds"] =
            json!(u32::try_from(budget["refresh_interval_seconds"].as_u64()?).ok()?);
    }
    Some(json!({
        "persistent_instructions":text(&messages["persistent_instructions"],65536)?,
        "persistent_turn_budget":timer
    }))
}

pub(super) fn row(m: &Value) -> Option<Value> {
    let slug = text(&m["slug"], 256)?;
    let mut c = json!({});
    for k in [
        "supported_in_api",
        "supports_parallel_tool_calls",
        "support_verbosity",
        "supports_reasoning_effort_updates",
    ] {
        if m[k].is_boolean() {
            c[k] = m[k].clone();
        }
    }
    for k in ["context_window", "max_context_window", "priority"] {
        if m[k].is_u64() {
            c[k] = m[k].clone();
        }
    }
    for k in [
        "default_reasoning_level",
        "visibility",
        "shell_type",
        "apply_patch_tool_type",
        "web_search_tool_type",
        "web_search_provider",
        "description",
    ] {
        if let Some(s) = text(&m[k], if k == "description" { 4096 } else { 64 }) {
            c[k] = json!(s);
        }
    }
    for k in ["experimental_supported_tools", "input_modalities"] {
        if let Some(items) = m[k].as_array() {
            c[k] = json!(
                items
                    .iter()
                    .filter_map(|s| text(s, 128))
                    .collect::<Vec<_>>()
            );
        }
    }
    if let Some(items) = m["service_tiers"].as_array() {
        c["service_tiers"] = Value::Array(
            items
                .iter()
                .filter_map(|tier| {
                    let id = text(&tier["id"], 64)?;
                    let mut item = json!({"id":id,"name":text(&tier["name"],256).unwrap_or(id)});
                    if let Some(d) = text(&tier["description"], 4096) {
                        item["description"] = json!(d);
                    }
                    Some(item)
                })
                .collect(),
        );
    }
    let trunc = &m["truncation_policy"];
    if matches!(trunc["mode"].as_str(), Some("tokens" | "bytes"))
        && trunc["limit"].as_u64().is_some_and(|n| n > 0)
    {
        c["truncation_policy"] = json!({"mode":trunc["mode"],"limit":trunc["limit"]});
    }
    let mut efforts = Vec::new();
    for level in m["supported_reasoning_levels"]
        .as_array()
        .into_iter()
        .flatten()
    {
        if let Some(e) = text(level.get("effort").unwrap_or(level), 64)
            && !efforts.contains(&e)
        {
            efforts.push(e);
        }
    }
    let checked = efforts.contains(&"persistent");
    if checked && let Some(messages) = persistent(&m["model_messages"]) {
        c["model_messages"] = messages;
    }
    c["supported_reasoning_levels"] = json!(efforts);
    Some(
        json!({"id":slug,"name":text(&m["display_name"],256).unwrap_or(slug),
        "visible":m["visibility"]=="list","persistent_checked":checked,"catalog":c}),
    )
}

#[test]
fn refresh_preserves_persistent_capabilities() {
    let m = json!({"slug":"example","visibility":"list","supported_in_api":true,
        "supported_reasoning_levels":[{"effort":"persistent"}],
        "model_messages":{"persistent_instructions":"Continue","persistent_turn_budget":{
            "instructions":"Budget","deadline_template":"Until {{deadline}}","budget_seconds":900}},
        "experimental_supported_tools":["clock"],"supports_reasoning_effort_updates":true});
    let r = row(&m).unwrap();
    assert!(crate::codex_uds::profile(&r, "example").is_some());
    assert_eq!(
        r["catalog"]["supported_reasoning_levels"],
        json!(["persistent"])
    );
}
