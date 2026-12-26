//! Dedicated search and image operations use the selected slot's ordinary OAuth account, even for SIWC inference.
use super::*;
use gateway_platform::codex_oauth::{
    DEFAULT_CODEX_ORIGINATOR, DEFAULT_CODEX_USER_AGENT, DEFAULT_CODEX_VERSION,
    strip_codex_account_op_identity,
};
use serde_json::Value;

const SEARCH_URL: &str = "https://chatgpt.com/backend-api/codex/alpha/search";

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum SlotOp {
    Search,
    Generate,
    Edit,
}

impl SlotOp {
    pub(super) fn parse(op: &str) -> Option<Self> {
        match op {
            "search" => Some(Self::Search),
            "images_generate" => Some(Self::Generate),
            "images_edit" => Some(Self::Edit),
            _ => None,
        }
    }

    fn url(self) -> &'static str {
        match self {
            Self::Search => SEARCH_URL,
            Self::Generate => "https://chatgpt.com/backend-api/codex/images/generations",
            Self::Edit => "https://chatgpt.com/backend-api/codex/images/edits",
        }
    }

    fn unavailable(self) -> GatewayError {
        if self != Self::Search {
            return GatewayError::Blocked {
                http_status: 503,
                code: "codex_images_unavailable".into(),
                message: "The image account or its bound exit is unavailable.".into(),
            };
        }
        GatewayError::Blocked {
            http_status: 503,
            code: "codex_search_unavailable".into(),
            message: "The selected search account or its bound exit is unavailable.".into(),
        }
    }
}

fn slot_request(
    op: SlotOp,
    vm: &VmRuntimeRecord,
    workspace: &str,
    token: &str,
    mut payload: Value,
    headers: &BTreeMap<String, String>,
) -> Result<reqwest::RequestBuilder, GatewayError> {
    if vm.status != "running"
        || !vm.schedulable
        || !vm.proxy_ready
        || workspace.is_empty()
        || vm.account_id.as_deref() != Some(workspace)
        || token.trim().is_empty()
    {
        return Err(op.unavailable());
    }
    let exit = gateway_store::bound_codex_egress(vm.proxy_id.as_deref(), vm.proxy_url.as_deref());
    // Use the same HTTPS-only, no-redirect client as the slot's Responses transport.
    let client = crate::siwc::client(exit.as_deref()).map_err(|_| op.unavailable())?;
    strip_codex_account_op_identity(&mut payload);
    let mut request = client
        .post(op.url())
        .bearer_auth(token.trim())
        .header("chatgpt-account-id", workspace)
        .header("originator", DEFAULT_CODEX_ORIGINATOR)
        .header("version", DEFAULT_CODEX_VERSION)
        .header(http::header::USER_AGENT, DEFAULT_CODEX_USER_AGENT)
        .header(
            http::header::ACCEPT,
            if op != SlotOp::Search && payload["stream"] == true {
                "text/event-stream"
            } else {
                "application/json"
            },
        )
        .json(&payload);
    if let Some(raw) = headers.get("x-codex-turn-metadata")
        && let Ok(mut turn @ Value::Object(_)) = serde_json::from_str::<Value>(raw)
    {
        strip_codex_account_op_identity(&mut turn);
        request = request.header("x-codex-turn-metadata", turn.to_string());
    }
    if op != SlotOp::Search
        && let Some(id) = headers.get("x-codex-image-turn-id")
        && let Ok(id) = http::HeaderValue::from_str(id)
    {
        request = request.header("x-codex-image-turn-id", id);
    }
    Ok(request)
}

impl CodexUdsClient {
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn dispatch_slot_op(
        &self,
        op: SlotOp,
        vm: &VmRuntimeRecord,
        account_ref: &str,
        body: Option<&Value>,
        headers: &BTreeMap<String, String>,
        first: Duration,
        idle: Duration,
    ) -> Result<CodexUpstreamResponse, GatewayError> {
        if account_ref != vm.vm_id || !is_valid_codex_account_ref(account_ref) {
            return Err(op.unavailable());
        }
        let dir = self.project_root.join("vms").join(account_ref);
        if dir.is_symlink() || dir.join("codex-credentials.json").is_symlink() {
            return Err(op.unavailable());
        }
        let (workspace, token) = self
            .dedicated_credential(vm)
            .await
            .map_err(|_| op.unavailable())?
            .ok_or_else(|| op.unavailable())?;
        let active = self
            .fleet_store
            .get_vm(account_ref)
            .ok_or_else(|| op.unavailable())?;
        if active.node_key != vm.node_key
            || active.account_id != vm.account_id
            || active.proxy_id != vm.proxy_id
            || active.proxy_url != vm.proxy_url
        {
            return Err(op.unavailable());
        }
        let payload = body
            .filter(|b| b.is_object())
            .ok_or_else(|| op.unavailable())?;
        let req = slot_request(op, &active, &workspace, &token, payload.clone(), headers)?;
        // Existing action dispatch owns the overall deadline, bounded body read,
        // quota observation, and one same-slot refresh on a token_expired 401.
        let res = match tokio::time::timeout(first, req.send()).await {
            Ok(Ok(response)) => response,
            // A lost image response may have already incurred usage. Never
            // ask the switch loop to generate another copy on a different exit.
            _ if op != SlotOp::Search => {
                return Err(GatewayError::Blocked {
                    http_status: 502,
                    code: "codex_image_outcome_unknown".into(),
                    message: "The image request outcome is unknown.".into(),
                });
            }
            Ok(Err(e)) if !e.is_timeout() => {
                return Err(GatewayError::Upstream(
                    "Codex search transport failed".into(),
                ));
            }
            _ => {
                return Err(GatewayError::UpstreamTimeout(
                    "Codex search timed out".into(),
                ));
            }
        };
        let mut headers = res.headers().clone();
        if op != SlotOp::Search && res.status().is_server_error() {
            headers.insert("x-should-failover", http::HeaderValue::from_static("false"));
        }
        Ok(CodexUpstreamResponse {
            status: res.status(),
            headers,
            body: CodexBodyStream::Http(ApiDirectBodyStream::from_reqwest_response(res, idle)),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn slot_images_keep_mapped_body_and_stream_without_client_credentials() {
        let vm = VmRuntimeRecord {
            status: "running".into(),
            schedulable: true,
            proxy_ready: true,
            account_id: Some("workspace".into()),
            proxy_id: Some("slot".into()),
            proxy_url: Some("http://127.0.0.1:8080".into()),
            ..Default::default()
        };
        for (op, path, stream) in [
            ("images_generate", "generations", false),
            ("images_edit", "edits", true),
        ] {
            let mut body =
                json!({"model":"gpt-image-2.6-sunburst","prompt":"test","stream":stream});
            if stream {
                body["images"] = json!([{"image_url":"data:image/png;base64,abc"}]);
            }
            let op = SlotOp::parse(op).unwrap();
            let headers = BTreeMap::from([
                ("authorization".into(), "inbound".into()),
                ("cookie".into(), "ignored".into()),
            ]);
            let req = slot_request(op, &vm, "workspace", "local", body.clone(), &headers)
                .unwrap()
                .build()
                .unwrap();
            assert_eq!(
                req.url().as_str(),
                format!("https://chatgpt.com/backend-api/codex/images/{path}")
            );
            assert_eq!(req.headers()["authorization"], "Bearer local");
            assert_eq!(req.headers()["chatgpt-account-id"], "workspace");
            assert!(req.headers().get("cookie").is_none());
            assert_eq!(
                req.headers()["accept"],
                if stream {
                    "text/event-stream"
                } else {
                    "application/json"
                }
            );
            assert_eq!(
                serde_json::from_slice::<Value>(req.body().unwrap().as_bytes().unwrap()).unwrap(),
                body
            );
            assert!(slot_request(op, &vm, "changed", "local", body, &headers).is_err());
        }
        assert!(SlotOp::parse("images_generate/other").is_none());
    }

    #[test]
    fn dedicated_search_uses_slot_oauth_and_only_sanitized_metadata() {
        let mut vm = VmRuntimeRecord {
            status: "running".into(),
            schedulable: true,
            proxy_ready: true,
            account_id: Some("workspace".into()),
            proxy_id: Some("slot-exit".into()),
            proxy_url: Some("http://127.0.0.1:8080".into()),
            ..Default::default()
        };
        let headers = BTreeMap::from([
            ("authorization".to_owned(), "Bearer inbound".to_owned()),
            (
                "x-codex-turn-metadata".to_owned(),
                json!({"turn_id":"turn","installation_id":"client"}).to_string(),
            ),
        ]);
        let body = json!({"query":"test","installation_id":"client"});
        let req = slot_request(
            SlotOp::Search,
            &vm,
            "workspace",
            "slot-token",
            body.clone(),
            &headers,
        )
        .unwrap()
        .build()
        .unwrap();
        assert_eq!(req.url().as_str(), SEARCH_URL);
        assert_eq!(req.headers()["authorization"], "Bearer slot-token");
        assert_eq!(req.headers()["chatgpt-account-id"], "workspace");
        assert_eq!(
            req.headers()["x-codex-turn-metadata"],
            r#"{"turn_id":"turn"}"#
        );
        assert_eq!(
            serde_json::from_slice::<Value>(req.body().unwrap().as_bytes().unwrap()).unwrap(),
            json!({"query":"test"})
        );
        assert!(
            slot_request(
                SlotOp::Search,
                &vm,
                "other",
                "slot-token",
                body.clone(),
                &headers
            )
            .is_err()
        );
        vm.proxy_url = None;
        assert!(
            slot_request(
                SlotOp::Search,
                &vm,
                "workspace",
                "slot-token",
                body,
                &headers
            )
            .is_err()
        );
    }
}
