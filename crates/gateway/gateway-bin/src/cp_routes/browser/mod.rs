//! Admin-only ShardBrowser lifecycle. The profile belongs to the slot. The
//! browser, display and bound relay are all owned by one short-lived task.
mod cdp;
mod runtime;
use super::{
    CpRoutesState,
    vm_codex::{codex_maint_exclusive, host_proxy_url_for_vm},
};
use axum::{
    Extension,
    body::Body,
    extract::{
        State,
        ws::{Message, WebSocket},
    },
    response::Response,
    routing::{MethodRouter, get, post},
};
use gateway_upstream::siwc;
use http::StatusCode;
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, LazyLock},
    time::Duration,
};
use tokio::{
    sync::{Mutex, mpsc, watch},
    time::timeout,
};
use uuid::Uuid;
use vm2_panel::{
    acl::PanelRole,
    auth::AuthContext,
    body::read_json_body_or_empty,
    handlers::{RequestMeta, slots::credw::authlink, ws::WsAttach},
    response::{json as reply, ok},
    routes::spec::Method,
    state::PanelState,
    ws::{TicketEntry, WsKind},
};
use vm2_slot::jscompat_local::json::JsValue;
use vm2_slot::json_bridge::to_serde;

type Result<T> = std::result::Result<T, &'static str>;
const FAILED: &str = "browser_start_failed";
const CLOSED: &str = "browser_closed";
struct Session {
    id: String,
    generation: String,
    account: Option<String>,
    purpose: String,
    status: watch::Receiver<Value>,
    stop: watch::Sender<bool>,
    events: mpsc::Sender<WebSocket>,
    finished: tokio::task::JoinHandle<()>,
}
static CURRENT: LazyLock<Mutex<Option<Session>>> = LazyLock::new(Default::default);
fn error(status: StatusCode, code: &str) -> Response {
    reply(
        status,
        &json!({"ok":false,"error":{"code":code,"message":code}}),
    )
}
fn success(data: Value) -> Response {
    reply(StatusCode::OK, &ok(data))
}
pub fn handlers() -> Vec<(Method, &'static str, MethodRouter<PanelState>)> {
    vec![
        (Method::Get, "/api/panel/account-browser", get(handle)),
        (
            Method::Post,
            "/api/panel/account-browser/check",
            post(handle),
        ),
        (
            Method::Post,
            "/api/panel/account-browser/install",
            post(handle),
        ),
        (Method::Get, "/api/panel/vms/:id/browser", get(handle)),
        (
            Method::Post,
            "/api/panel/vms/:id/browser/open",
            post(handle),
        ),
        (
            Method::Post,
            "/api/panel/vms/:id/browser/close",
            post(handle),
        ),
        (
            Method::Post,
            "/api/panel/vms/:id/browser-ticket",
            post(handle),
        ),
        (
            Method::Post,
            "/api/panel/vms/:id/openai-api/browser-ticket",
            post(handle),
        ),
    ]
}
struct Context {
    id: String,
    cp: Arc<CpRoutesState>,
    state: PanelState,
    meta: RequestMeta,
    auth: AuthContext,
    purpose: String,
    account: Option<String>,
    session: String,
    url: String,
    proxy: String,
}
impl Context {
    fn slot(&self) -> Result<Value> {
        let vm = self
            .cp
            .vm_store
            .read(&self.id)
            .ok()
            .flatten()
            .ok_or("vm_not_found")?;
        let vm = to_serde(&JsValue::Object(vm));
        if !vm2_schedcfg::codex::is_codex_vm(&vm) {
            return Err("not_gpt_slot");
        }
        if let Some(expected) = &self.account
            && super::vm_codex::load_codex_slot(&self.cp, &self.id)
                .map_or(true, |s| &s.account_id != expected)
        {
            return Err("account_changed");
        }
        Ok(vm)
    }
    fn check(&self) -> Result<()> {
        if !codex_maint_exclusive(&self.cp)
            || host_proxy_url_for_vm(&self.slot()?).as_deref() != Some(&self.proxy)
        {
            return Err("browser_binding_changed");
        }
        Ok(())
    }
    async fn record_profile(&self) -> Result<()> {
        let c = self
            .cp
            .vm2_store
            .db()
            .write()
            .await
            .map_err(|_| "browser_profile_unavailable")?;
        let now = CpRoutesState::now_iso();
        // Keep the installed profile and any previously saved Billing session
        // intact. A browser opened for a different account may not reuse it.
        let n=c.execute("INSERT INTO slot_browser_profiles(vm_id,account_id,created_at,updated_at)
            VALUES($1,$2,$3,$3) ON CONFLICT(vm_id) DO UPDATE SET
            updated_at=EXCLUDED.updated_at,account_id=coalesce(NULLIF(slot_browser_profiles.account_id,''),EXCLUDED.account_id)
            WHERE EXCLUDED.account_id IS NULL OR NULLIF(slot_browser_profiles.account_id,'') IS NULL OR slot_browser_profiles.account_id=EXCLUDED.account_id",
            &[&self.id,&self.account,&now]).await.map_err(|_|"browser_profile_unavailable")?;
        if n != 1 {
            return Err("browser_account_mismatch");
        }
        Ok(())
    }
    async fn prepare(&mut self) -> Result<()> {
        self.proxy = host_proxy_url_for_vm(&self.slot()?).ok_or("proxy_required")?;
        let data = match self.purpose.as_str() {
            "siwc" => {
                let slot = siwc::Slot::new(&self.cp.project_root, &self.id).map_err(|_| FAILED)?;
                let a = siwc::start(&slot).map_err(|_| FAILED)?;
                if a["session_id"] != self.session {
                    return Err("siwc_session_expired");
                }
                a
            }
            "oauth" => {
                self.meta.path = format!("/api/panel/vms/{}/oauth/generate-auth-url", self.id);
                let r = authlink::generate_auth_url(
                    State(self.state.clone()),
                    Extension(self.meta.clone()),
                    Body::from(r#"{"flavor":"codex"}"#),
                )
                .await;
                let data = panel_data(r).await?;
                self.session = data["session_id"].as_str().ok_or(FAILED)?.to_owned();
                data
            }
            "platform" => json!({"auth_url":"https://platform.openai.com/"}),
            _ => return Err("invalid_browser_purpose"),
        };
        self.url = data["auth_url"]
            .as_str()
            .filter(|s| s.starts_with("https://"))
            .ok_or(FAILED)?
            .to_owned();
        Ok(())
    }
    async fn callback(&self, url: &str) -> Result<Value> {
        self.check()?;
        match self.purpose.as_str() {
            "siwc" => {
                let slot = siwc::Slot::new(&self.cp.project_root, &self.id).map_err(|_| FAILED)?;
                let client = siwc::client(Some(&self.proxy)).map_err(|_| FAILED)?;
                siwc::finish(&slot, &client, &self.session, url)
                    .await
                    .map_err(|_| "siwc_callback_failed")?;
                self.cp.notify_topology_resync("siwc", &["vms"]);
                Ok(
                    json!({"type":"status","status":"oauth_complete","siwc_session_id":self.session}),
                )
            }
            "oauth" => {
                let mut meta = self.meta.clone();
                meta.path = format!("/api/panel/vms/{}/oauth/exchange-code", self.id);
                let body = json!({"session_id":self.session,"code":url,"flavor":"codex"});
                let r = authlink::exchange_code(
                    State(self.state.clone()),
                    Extension(meta),
                    Extension(self.auth.clone()),
                    Body::from(body.to_string()),
                )
                .await;
                let data = panel_data(r).await?;
                Ok(json!({"type":"status","status":"oauth_complete","result":data}))
            }
            _ => Err("invalid_browser_purpose"),
        }
    }
}
async fn panel_data(r: Response) -> Result<Value> {
    if !r.status().is_success() {
        return Err("browser_oauth_failed");
    }
    let bytes = axum::body::to_bytes(r.into_body(), 1024 * 1024)
        .await
        .map_err(|_| FAILED)?;
    let v: Value = serde_json::from_slice(&bytes).map_err(|_| FAILED)?;
    if v["ok"] != true {
        return Err("browser_oauth_failed");
    }
    Ok(v["data"].clone())
}

async fn handle(
    State(state): State<PanelState>,
    Extension(cp): Extension<Arc<CpRoutesState>>,
    Extension(meta): Extension<RequestMeta>,
    Extension(auth): Extension<AuthContext>,
    body: Body,
) -> Response {
    if auth.identity().role != PanelRole::Admin {
        return error(StatusCode::FORBIDDEN, "forbidden");
    }
    if meta.method != "GET" && !codex_maint_exclusive(&cp) {
        return error(StatusCode::SERVICE_UNAVAILABLE, "not_leader");
    }
    let action = meta.path.rsplit('/').next().unwrap_or_default();
    let mut current = CURRENT.lock().await;
    if current.as_ref().is_some_and(|s| s.finished.is_finished()) {
        *current = None;
    }
    if meta.path.starts_with("/api/panel/account-browser") {
        return runtime::manage(&cp.data_dir, action, current.is_some()).await;
    }
    let id = meta.path.split('/').nth(4).unwrap_or_default().to_owned();
    if !vm2_slot::vm_file::is_valid_vm_id(&id) {
        return error(StatusCode::BAD_REQUEST, "invalid_vm_id");
    }
    let input = read_json_body_or_empty(body, 16384).await;
    let account = input["account_id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let same = current.as_ref().is_some_and(|s| s.id == id);
    if action == "browser" {
        return success(if let Some(s) = current.as_ref().filter(|s| s.id == id) {
            let mut view = s.status.borrow().clone();
            view["active"] = json!(true);
            view["purpose"] = json!(s.purpose);
            if view["status"] == "oauth_complete" {
                view["authorization"] = view.clone();
            }
            view
        } else {
            json!({"active":false,"status":"closed"})
        });
    }
    if action == "open" {
        if current.is_some() || runtime::busy() {
            return error(StatusCode::CONFLICT, "browser_busy");
        }
        let mut ctx = Context {
            id: id.clone(),
            cp,
            state,
            meta,
            auth,
            account: account.clone(),
            purpose: input["purpose"].as_str().unwrap_or("oauth").to_owned(),
            session: input["session_id"].as_str().unwrap_or_default().to_owned(),
            url: String::new(),
            proxy: String::new(),
        };
        if let Err(code) = ctx.prepare().await {
            return error(StatusCode::CONFLICT, code);
        }
        if let Err(code) = ctx.record_profile().await {
            return error(StatusCode::CONFLICT, code);
        }
        let generation = Uuid::new_v4().to_string();
        let purpose = ctx.purpose.clone();
        let (stop, shutdown) = watch::channel(false);
        let (events, rx) = mpsc::channel(1);
        let (status_tx, status) =
            watch::channel(json!({"type":"status","status":"starting","purpose":purpose}));
        let finished = tokio::spawn(async move {
            let mut stop = shutdown.clone();
            if let Err(code) = cdp::run(ctx, rx, shutdown, status_tx.clone()).await {
                status_tx.send_replace(
                    json!({"type":"status","status":"error","error":code,"message":code}),
                );
                let _ = timeout(Duration::from_secs(30), stop.changed()).await;
            }
        });
        *current = Some(Session {
            id,
            generation,
            account,
            purpose,
            status,
            stop,
            events,
            finished,
        });
        return success(json!({"active":true,"status":"starting"}));
    }
    if !same && action == "close" {
        return success(json!({"active":false,"status":"closed"}));
    }
    let Some(s) = current
        .as_mut()
        .filter(|s| s.id == id && s.account == account)
    else {
        return error(StatusCode::CONFLICT, "browser_not_active");
    };
    if action == "close" {
        s.stop.send_replace(true);
        if timeout(Duration::from_secs(15), &mut s.finished)
            .await
            .is_err()
        {
            return error(StatusCode::CONFLICT, "browser_close_failed");
        }
        state.tickets.revoke_target(WsKind::AccountBrowser, &id);
        *current = None;
        return success(json!({"active":false,"status":"closed"}));
    }
    if s.status.borrow()["status"] == "error" {
        return error(StatusCode::CONFLICT, "browser_start_failed");
    }
    match state.tickets.issue(
        WsKind::AccountBrowser,
        &id,
        json!({"generation":s.generation}),
        None,
        state.now(),
    ) {
        Ok((ticket, _)) => {
            success(json!({"ticket":ticket,"url":format!("/api/panel/vms/{id}/browser/ws")}))
        }
        Err(_) => error(StatusCode::TOO_MANY_REQUESTS, "browser_ticket_limit"),
    }
}

pub struct Attach(pub Arc<dyn WsAttach>);
#[async_trait::async_trait]
impl WsAttach for Attach {
    async fn admit(&self, e: &TicketEntry, q: &str) -> std::result::Result<(), StatusCode> {
        if e.kind != WsKind::AccountBrowser {
            return self.0.admit(e, q).await;
        }
        if CURRENT.lock().await.as_ref().is_some_and(|s| {
            s.id == e.resource_id
                && e.data["generation"] == s.generation
                && !s.finished.is_finished()
        }) {
            Ok(())
        } else {
            Err(StatusCode::CONFLICT)
        }
    }
    async fn attach(&self, e: TicketEntry, q: String, ws: WebSocket) {
        if e.kind != WsKind::AccountBrowser {
            return self.0.attach(e, q, ws).await;
        }
        let current = CURRENT.lock().await;
        if let Some(s) = current
            .as_ref()
            .filter(|s| s.id == e.resource_id && e.data["generation"] == s.generation)
        {
            let _ = s.events.try_send(ws);
        }
    }
}
