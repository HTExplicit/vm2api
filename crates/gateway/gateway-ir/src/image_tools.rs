//! Canonical GPT image tool models (`gpt-image-2*`) and `gpt_model_policy.image_tools`
//! enforcement helpers shared between control-plane catalog routes and the Rust data plane.
//!
//! 1:1 port of `legacy/node/src/lib/protocol/image-tool-models.mjs` and
//! `isImageToolModelEnabled` in `legacy/node/src/lib/protocol/gpt-model-policy.mjs`.

use serde_json::Value;

use crate::model::FlatToolDef;

pub use crate::image_models::ImageModelSpec as ImageToolModelSpec;

/// The legacy GPT policy projects only the OpenAI entries.
pub const IMAGE_TOOL_MODELS: &[ImageToolModelSpec] =
    crate::image_models::IMAGE_MODELS.split_at(5).0;

pub fn default_image_mappings() -> Value {
    serde_json::json!({"gpt-image-2":"gpt-image-2.6-sunburst"})
}

pub fn validate_image_mappings(mappings: &Value, policy: &Value) -> Result<(), &'static str> {
    let rows = mappings.as_object().ok_or("图像映射必须是对象")?;
    let known = |id: &str| IMAGE_TOOL_MODELS.iter().any(|m| m.id == id);
    for (source, value) in rows {
        let target = value.as_str().unwrap_or_default();
        if !known(source) || !known(target) {
            return Err("仅可在已登记的 GPT 图像模型之间映射");
        }
        if is_image_tool_model_enabled(Some(policy), target) == Some(false) {
            return Err("图像映射目标已停用，请先恢复直通或更换目标");
        }
        let mut cursor = target;
        let mut seen = std::collections::HashSet::from([source.as_str()]);
        while let Some(next) = rows.get(cursor).and_then(Value::as_str) {
            if !seen.insert(cursor) {
                return Err("图像模型映射不能形成循环");
            }
            cursor = next;
        }
    }
    Ok(())
}

/// Keep snapshots pinned. A missing setting follows the default, an empty table opts out.
pub fn mapped_image_model<'a>(policy: Option<&Value>, source: &'a str) -> &'a str {
    let bare = source
        .trim()
        .split('/')
        .rfind(|s| !s.is_empty())
        .unwrap_or_default();
    let Some(spec) = IMAGE_TOOL_MODELS
        .iter()
        .find(|m| m.id.eq_ignore_ascii_case(bare))
    else {
        return source;
    };
    let mappings = policy.and_then(|p| p.get("image_model_mappings"));
    let default;
    let table = if let Some(table) = mappings {
        table
    } else {
        default = default_image_mappings();
        &default
    };
    let target = table.get(spec.id).and_then(Value::as_str);
    IMAGE_TOOL_MODELS
        .iter()
        .find(|m| Some(m.id) == target)
        .map_or(source, |m| m.id)
}

/// Canonical id for a known image model or one of its snapshots; `None` otherwise.
/// Mirrors `canonicalImageToolModel` in `legacy/node/src/lib/protocol/image-tool-models.mjs`.
pub fn canonical_image_tool_model(id: &str) -> Option<&'static str> {
    let trimmed = id.trim();
    if trimmed.is_empty() {
        return None;
    }
    let bare = trimmed
        .split('/')
        .rfind(|s| !s.is_empty())
        .unwrap_or(trimmed);
    let lower = bare.to_ascii_lowercase();
    for spec in IMAGE_TOOL_MODELS {
        if spec.id == lower || spec.snapshots.iter().any(|s| *s == lower) {
            return Some(spec.id);
        }
    }
    None
}

/// Extract an explicit `enabled` boolean from either `{"enabled": bool}` or a bare `bool`.
pub fn extract_image_tool_enabled(row: &Value) -> Option<bool> {
    row.get("enabled")
        .and_then(Value::as_bool)
        .or_else(|| row.as_bool())
}

/// Evaluates whether `id` is enabled in `gpt_model_policy.image_tools`.
///
/// Mirrors `isImageToolModelEnabled` in `legacy/node/src/lib/protocol/gpt-model-policy.mjs`:
/// - `None`: `id` is not a gateway-managed GPT image model (let upstream decide).
/// - `Some(false)`: known GPT image model explicitly disabled in `gpt_model_policy.image_tools`.
/// - `Some(true)`: known GPT image model enabled (or policy/entry absent, defaulting to enabled).
pub fn is_image_tool_model_enabled(gpt_policy: Option<&Value>, id: &str) -> Option<bool> {
    let canonical = canonical_image_tool_model(id)?;
    let Some(tools) = gpt_policy
        .and_then(|p| p.get("image_tools"))
        .and_then(Value::as_object)
    else {
        return Some(true);
    };
    if let Some(row) = tools.get(canonical) {
        if let Some(enabled) = extract_image_tool_enabled(row) {
            return Some(enabled);
        }
    }
    for (raw_key, row) in tools {
        if canonical_image_tool_model(raw_key) == Some(canonical) {
            if let Some(enabled) = extract_image_tool_enabled(row) {
                return Some(enabled);
            }
        }
    }
    Some(true)
}

/// Extracts non-empty `model` values from `body.tools[]` entries whose `type` is
/// `image_generation` or `image_gen`, preserving request order.
pub fn collect_image_generation_tool_models(body: &Value) -> Vec<String> {
    let additional = body
        .get("input")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|item| item.get("type").and_then(Value::as_str) == Some("additional_tools"));
    let tools = std::iter::once(body)
        .chain(additional)
        .filter_map(|obj| obj.get("tools").and_then(Value::as_array))
        .flatten();
    let mut out = Vec::new();
    for tool in tools {
        let ty = tool.get("type").and_then(Value::as_str).unwrap_or("");
        if ty == "image_generation" || ty == "image_gen" {
            if let Some(model) = tool
                .get("model")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                out.push(model.to_owned());
            }
        }
    }
    out
}

/// Extracts non-empty `model` values from normalized `FlatToolDef` entries whose
/// server tool type is `image_generation` or `image_gen`.
pub fn collect_image_generation_tool_models_from_flat(tools: &[FlatToolDef]) -> Vec<String> {
    let mut out = Vec::new();
    for tool in tools {
        let ty = tool
            .server_tool_type
            .as_deref()
            .or_else(|| {
                tool.raw_server_spec
                    .as_ref()
                    .and_then(|s| s.get("type"))
                    .and_then(Value::as_str)
            })
            .unwrap_or("");
        if ty == "image_generation" || ty == "image_gen" {
            if let Some(model) = tool
                .raw_server_spec
                .as_ref()
                .and_then(|s| s.get("model"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                out.push(model.to_owned());
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    #[test]
    fn image_mapping_is_single_hop_and_keeps_snapshots() {
        let alias = "gpt-image-2";
        let target = "gpt-image-2.6-sunburst";
        let snapshot = "gpt-image-2-2026-04-21";
        assert_eq!(super::mapped_image_model(None, alias), target);
        assert_eq!(super::mapped_image_model(None, snapshot), snapshot);
        let off = serde_json::json!({"image_model_mappings":{}});
        assert_eq!(super::mapped_image_model(Some(&off), alias), alias);
        let policy = serde_json::json!({"image_model_mappings":{(alias):target,(target):"gpt-image-2.6-flare"}});
        assert_eq!(super::mapped_image_model(Some(&policy), alias), target);
        let cycle = serde_json::json!({(alias):target,(target):alias});
        assert!(super::validate_image_mappings(&cycle, &off).is_err());
        assert!(
            super::validate_image_mappings(&serde_json::json!({(alias):"gpt-6"}), &off).is_err()
        );
        let lite = serde_json::json!({"input":[{"type":"additional_tools","tools":[{"type":"image_generation","model":alias}]}]});
        assert_eq!(
            super::collect_image_generation_tool_models(&lite),
            vec![alias]
        );
    }
    use super::*;
    use serde_json::json;

    #[test]
    fn is_image_tool_model_enabled_matches_legacy_semantics() {
        let policy = json!({
            "image_tools": {
                "gpt-image-2.6-flare": { "enabled": true },
                "gpt-image-2": { "enabled": false },
                "gpt-image-2.5-flare": false,
            }
        });
        assert_eq!(
            is_image_tool_model_enabled(Some(&policy), "gpt-image-2"),
            Some(false)
        );
        assert_eq!(
            is_image_tool_model_enabled(Some(&policy), "openai/GPT-IMAGE-2-2026-04-21/"),
            Some(false)
        );
        assert_eq!(
            is_image_tool_model_enabled(Some(&policy), "gpt-image-2.5-flare-2026-09-08"),
            Some(false)
        );
        assert_eq!(
            is_image_tool_model_enabled(Some(&policy), "gpt-image-2.6-flare"),
            Some(true)
        );
        // Omitted known model defaults to enabled.
        assert_eq!(
            is_image_tool_model_enabled(Some(&policy), "gpt-image-2.6-sunburst"),
            Some(true)
        );
        // Unknown / legacy models return None (let upstream decide).
        assert_eq!(
            is_image_tool_model_enabled(Some(&policy), "gpt-image-1"),
            None
        );
        assert_eq!(is_image_tool_model_enabled(Some(&policy), ""), None);
        // Missing policy defaults known models to enabled.
        assert_eq!(is_image_tool_model_enabled(None, "gpt-image-2"), Some(true));
    }

    #[test]
    fn collect_image_generation_tool_models_scans_all_matching_tools() {
        let body = json!({
            "tools": [
                { "type": "function", "name": "lookup" },
                { "type": "image_generation" },
                { "type": "image_generation", "model": " gpt-image-2.6-flare " },
                { "type": "image_gen", "model": "gpt-image-2-2026-04-21" }
            ]
        });
        assert_eq!(
            collect_image_generation_tool_models(&body),
            vec!["gpt-image-2.6-flare", "gpt-image-2-2026-04-21"]
        );
    }
}
