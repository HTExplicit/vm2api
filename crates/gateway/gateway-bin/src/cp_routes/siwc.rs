//! SIWC is managed by administrators only. No raw grant fields cross the panel API.
use super::{
    CpRoutesState,
    vm_codex::{codex_maint_exclusive, load_codex_slot},
};
use axum::{
    Extension,
    body::Body,
    response::Response,
    routing::{MethodRouter, delete, get, patch, post},
};
use gateway_upstream::{
    GatewayError,
    siwc::{self, Slot},
};
use http::StatusCode;
use serde_json::{Value, json};
use std::{
    sync::{Arc, Weak},
    time::Duration,
};
use vm2_panel::{
    acl::PanelRole,
    auth::AuthContext,
    body::read_json_body_or_empty,
    handlers::RequestMeta,
    response::{json as panel_json, ok},
    routes::spec::Method,
    state::PanelState,
};

pub fn handlers() -> Vec<(Method, &'static str, MethodRouter<PanelState>)> {
    vec![
        (Method::Get, "/api/panel/vms/:id/siwc", get(handle)),
        (Method::Patch, "/api/panel/vms/:id/siwc", patch(handle)),
        (Method::Delete, "/api/panel/vms/:id/siwc", delete(handle)),
        (Method::Post, "/api/panel/vms/:id/siwc/bind", post(handle)),
        (
            Method::Post,
            "/api/panel/vms/:id/siwc/callback",
            post(handle),
        ),
        (Method::Post, "/api/panel/vms/:id/siwc/cancel", post(handle)),
        (Method::Post, "/api/panel/vms/:id/siwc/models", post(handle)),
    ]
}
fn fail(status: StatusCode, code: &str) -> Response {
    panel_json(
        status,
        &json!({"ok":false,"error":{"code":code,"message":code}}),
    )
}
fn active(vm: &Value) -> bool {
    !matches!(vm["status"].as_str(), Some("disabled" | "stopped"))
        && vm["runtime"]["stopped"] != true
}
async fn handle(
    axum::extract::State(state): axum::extract::State<PanelState>,
    Extension(cp): Extension<Arc<CpRoutesState>>,
    Extension(meta): Extension<RequestMeta>,
    Extension(auth): Extension<AuthContext>,
    body: Body,
) -> Response {
    if auth.identity().role != PanelRole::Admin {
        return fail(StatusCode::FORBIDDEN, "forbidden");
    }
    let id = meta.path.split('/').nth(4).unwrap_or_default();
    if !vm2_slot::vm_file::is_valid_vm_id(id) {
        return fail(StatusCode::BAD_REQUEST, "invalid_vm_id");
    }
    let Ok(slot) = Slot::new(&cp.project_root, id) else {
        return fail(StatusCode::BAD_REQUEST, "invalid_vm_id");
    };
    let body = read_json_body_or_empty(body, 16384).await;
    let action = meta.path.rsplit('/').next().unwrap_or_default();
    let session = body["session_id"].as_str().unwrap_or_default();
    if meta.method != "GET" && !codex_maint_exclusive(&cp) {
        return fail(StatusCode::SERVICE_UNAVAILABLE, "not_leader");
    }
    if action == "bind"
        && let Err(response) =
            vm2_panel::handlers::siwc_terms::require_current_terms(&state, &auth).await
    {
        return response;
    }
    let result = match (meta.method.as_str(), action) {
        ("GET", "siwc") => slot.view(),
        ("DELETE", "siwc") => slot.unbind(),
        ("PATCH", "siwc") => match body["enabled"].as_bool() {
            Some(enabled) => slot.set_enabled(enabled),
            None => return fail(StatusCode::BAD_REQUEST, "invalid_siwc_mode"),
        },
        ("POST", "cancel") => Ok(json!({"cancelled":siwc::cancel(&slot,Some(session))})),
        ("POST", "bind" | "callback" | "models") => {
            let vm = match load_codex_slot(&cp, id) {
                Ok(vm) => vm,
                Err(e) => return e.into_response(),
            };
            let Ok(client) =
                siwc::client(crate::cp_routes::vm_codex::bound_exit(&vm.vm).as_deref())
            else {
                return fail(StatusCode::SERVICE_UNAVAILABLE, "siwc_proxy_required");
            };
            match action {
                "bind" => siwc::start(&slot),
                "callback" => {
                    siwc::finish(
                        &slot,
                        &client,
                        session,
                        body["callback_url"].as_str().unwrap_or_default(),
                    )
                    .await
                }
                _ => slot.refresh_models(&client, active(&vm.vm)).await,
            }
        }
        _ => return fail(StatusCode::NOT_FOUND, "not_found"),
    };
    match result {
        Ok(v) => {
            if meta.method != "GET" {
                cp.notify_topology_resync("siwc", &["vms"]);
            }
            panel_json(StatusCode::OK, &ok(v))
        }
        Err(GatewayError::Blocked {
            code, http_status, ..
        }) => fail(
            StatusCode::from_u16(http_status).unwrap_or(StatusCode::BAD_GATEWAY),
            &code,
        ),
        Err(_) => fail(StatusCode::BAD_GATEWAY, "siwc_request_failed"),
    }
}

pub fn maintain(weak: Weak<CpRoutesState>) {
    tokio::spawn(maintain_native_catalogs(weak.clone()));
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(30)).await;
            let Some(cp) = weak.upgrade() else { break };
            if !codex_maint_exclusive(&cp) {
                continue;
            }
            let dir = cp.vm_store.vms_dir();
            let Ok(ids) =
                tokio::task::spawn_blocking(move || vm2_slot::vm_file::list_slot_ids(&dir)).await
            else {
                continue;
            };
            for id in ids {
                if !codex_maint_exclusive(&cp) {
                    break;
                }
                let Ok(slot) = Slot::new(&cp.project_root, &id) else {
                    continue;
                };
                let Ok(view) = slot.view() else { continue };
                if view["bound"] != true {
                    continue;
                }
                let now = CpRoutesState::now_ms();
                let due = view["next_refresh_at"].as_i64().is_some_and(|t| t <= now);
                let catalog_due = view["enabled"] == true
                    && view["access_valid"] == true
                    && now.saturating_sub(view["models_fetched_at"].as_i64().unwrap_or_default())
                        >= 600_000;
                if !due && !catalog_due {
                    continue;
                }
                let Ok(vm) = load_codex_slot(&cp, &id) else {
                    continue;
                };
                if !active(&vm.vm)
                    || vm.vm["schedule_manual"] == false && vm.vm["schedulable"] == false
                {
                    continue;
                }
                let Ok(client) =
                    siwc::client(crate::cp_routes::vm_codex::bound_exit(&vm.vm).as_deref())
                else {
                    continue;
                };
                if due {
                    let _ = slot.access(&client, true).await;
                } else if catalog_due {
                    let _ = slot.refresh_models(&client, false).await;
                }
                cp.notify_topology_resync("siwc_refresh", &["vms"]);
            }
        }
    });
}

// A slow catalog request must never delay an SIWC token exchange. This loop
// is serial, skips stopped/held slots and has no inference or refresh path.
async fn maintain_native_catalogs(weak: Weak<CpRoutesState>) {
    use super::{
        codex_catalog::{CODEX_CATALOG_ORIGINATOR, CODEX_MODELS_URL, account_catalog_version},
        vm_codex::bound_exit,
    };
    use std::collections::HashMap;
    let mut retries = HashMap::<String, i64>::new();
    loop {
        tokio::time::sleep(Duration::from_secs(30)).await;
        let Some(cp) = weak.upgrade() else { break };
        if !codex_maint_exclusive(&cp) {
            continue;
        }
        let dir = cp.vm_store.vms_dir();
        let Ok(ids) =
            tokio::task::spawn_blocking(move || vm2_slot::vm_file::list_slot_ids(&dir)).await
        else {
            continue;
        };
        let version = account_catalog_version(&cp);
        let active_native = |vm: &Value| {
            active(vm)
                && vm["status"] == "running"
                && vm["schedule_off"] != true
                && vm["schedulable"] != false
                && vm["node_id"]
                    .as_str()
                    .is_none_or(|id| id.is_empty() || id == "local")
        };
        retries.retain(|_, next| *next > CpRoutesState::now_ms());
        for id in ids {
            if !codex_maint_exclusive(&cp) {
                break;
            }
            if retries.contains_key(&id) {
                continue;
            }
            let Ok(vm) = load_codex_slot(&cp, &id) else {
                continue;
            };
            if !active_native(&vm.vm) || vm.access.is_empty() {
                continue;
            }
            let Ok(slot) = Slot::new(&cp.project_root, &id) else {
                continue;
            };
            let Ok(record) = slot.record() else { continue };
            if record.is_some_and(|r| r["enabled"] == true) || !slot.native_catalog_due(&vm.access)
            {
                continue;
            }
            let exit = bound_exit(&vm.vm);
            let Ok(client) = siwc::client(exit.as_deref()) else {
                continue;
            };
            retries.insert(id.clone(), CpRoutesState::now_ms() + 60_000);
            let mut req = client
                .get(CODEX_MODELS_URL)
                .query(&[("client_version", version.as_str())])
                .timeout(Duration::from_secs(15))
                .bearer_auth(&vm.access)
                .header("accept", "application/json")
                .header(
                    "user-agent",
                    format!("{CODEX_CATALOG_ORIGINATOR}/{version} (linux x86_64)"),
                )
                .header("originator", CODEX_CATALOG_ORIGINATOR)
                .header("version", &version);
            if !vm.account_id.is_empty() {
                req = req.header("chatgpt-account-id", &vm.account_id);
            }
            let Ok(res) = req.send().await else { continue };
            if !res.status().is_success()
                || res.content_length().is_some_and(|s| s > 16 * 1024 * 1024)
            {
                continue;
            }
            let Ok(payload) = res.json::<Value>().await else {
                continue;
            };
            if !codex_maint_exclusive(&cp) {
                break;
            }
            let Ok(current) = load_codex_slot(&cp, &id) else {
                continue;
            };
            if active_native(&current.vm)
                && bound_exit(&current.vm) == exit
                && current.access == vm.access
                && current.account_id == vm.account_id
                && slot.save_native_catalog(&vm.access, &payload).is_ok()
            {
                retries.remove(&id);
            }
        }
    }
}
