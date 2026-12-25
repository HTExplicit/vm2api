//! Search uses the selected slot's ordinary OAuth account, even for SIWC inference.
use super::*;
use gateway_platform::codex_oauth::{
    DEFAULT_CODEX_ORIGINATOR, DEFAULT_CODEX_USER_AGENT, DEFAULT_CODEX_VERSION,
    strip_codex_account_op_identity,
};
use serde_json::Value;

const SEARCH_URL: &str = "https://chatgpt.com/backend-api/codex/alpha/search";

fn unavailable() -> GatewayError {
    GatewayError::Blocked {
        http_status: 503,
        code: "codex_search_unavailable".into(),
        message: "The selected search account or its bound exit is unavailable.".into(),
    }
}

fn search_request(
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
        return Err(unavailable());
    }
    let exit = gateway_store::bound_codex_egress(vm.proxy_id.as_deref(), vm.proxy_url.as_deref());
    // Use the same HTTPS-only, no-redirect client as the slot's Responses transport.
    let client = crate::siwc::client(exit.as_deref()).map_err(|_| unavailable())?;
    strip_codex_account_op_identity(&mut payload);
    let mut request = client
        .post(SEARCH_URL)
        .bearer_auth(token.trim())
        .header("chatgpt-account-id", workspace)
        .header("originator", DEFAULT_CODEX_ORIGINATOR)
        .header("version", DEFAULT_CODEX_VERSION)
        .header(http::header::USER_AGENT, DEFAULT_CODEX_USER_AGENT)
        .header(http::header::ACCEPT, "application/json")
        .json(&payload);
    if let Some(raw) = headers.get("x-codex-turn-metadata")
        && let Ok(mut turn @ Value::Object(_)) = serde_json::from_str::<Value>(raw)
    {
        strip_codex_account_op_identity(&mut turn);
        request = request.header("x-codex-turn-metadata", turn.to_string());
    }
    Ok(request)
}

impl CodexUdsClient {
    pub(super) async fn dispatch_slot_search(
        &self,
        vm: &VmRuntimeRecord,
        account_ref: &str,
        body: Option<&Value>,
        headers: &BTreeMap<String, String>,
        first: Duration,
        idle: Duration,
    ) -> Result<CodexUpstreamResponse, GatewayError> {
        if account_ref != vm.vm_id || !is_valid_codex_account_ref(account_ref) {
            return Err(unavailable());
        }
        let dir = self.project_root.join("vms").join(account_ref);
        if dir.is_symlink() || dir.join("codex-credentials.json").is_symlink() {
            return Err(unavailable());
        }
        let (workspace, token) = self
            .dedicated_credential(vm)
            .await
            .map_err(|_| unavailable())?
            .ok_or_else(unavailable)?;
        let active = self
            .fleet_store
            .get_vm(account_ref)
            .ok_or_else(unavailable)?;
        if active.node_key != vm.node_key
            || active.account_id != vm.account_id
            || active.proxy_id != vm.proxy_id
            || active.proxy_url != vm.proxy_url
        {
            return Err(unavailable());
        }
        let payload = body.filter(|b| b.is_object()).ok_or_else(unavailable)?;
        let req = search_request(&active, &workspace, &token, payload.clone(), headers)?;
        // Existing action dispatch owns the overall deadline, bounded body read,
        // quota observation, and one same-slot refresh on a token_expired 401.
        let res = tokio::time::timeout(first, req.send())
            .await
            .map_err(|_| GatewayError::UpstreamTimeout("Codex search timed out".into()))?
            .map_err(|e| {
                if e.is_timeout() {
                    GatewayError::UpstreamTimeout("Codex search timed out".into())
                } else {
                    GatewayError::Upstream("Codex search transport failed".into())
                }
            })?;
        Ok(CodexUpstreamResponse {
            status: res.status(),
            headers: res.headers().clone(),
            body: CodexBodyStream::Http(ApiDirectBodyStream::from_reqwest_response(res, idle)),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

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
        let req = search_request(&vm, "workspace", "slot-token", body.clone(), &headers)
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
        assert!(search_request(&vm, "other", "slot-token", body.clone(), &headers).is_err());
        vm.proxy_url = None;
        assert!(search_request(&vm, "workspace", "slot-token", body, &headers).is_err());
    }
}
