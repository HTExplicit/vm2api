//! Sign in with ChatGPT grants. Keep the existing per-slot JSON format. A grant
//! never follows a VM ID across a change of the underlying OAuth account.
mod bind;
mod catalog;
mod collaboration;
mod journal;
mod responses;
pub use bind::{cancel, finish, start};
pub use responses::WsConnection;
pub(crate) use responses::dispatch;

use crate::error::GatewayError;
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use serde_json::{Value, json};
use std::fs;
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::time::Duration;
use uuid::Uuid;

pub type Result<T> = std::result::Result<T, GatewayError>;
const RESOURCE: &str = "https://api.openai.com/v1";
const ISSUER: &str = "https://auth.openai.com";
const PLAN: &str = "chatgpt.tokens.use.direct";
fn now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}
fn error(status: u16, code: &'static str) -> GatewayError {
    GatewayError::Blocked {
        http_status: status,
        code: code.into(),
        message: code.to_owned(),
    }
}
fn storage() -> GatewayError {
    error(503, "siwc_storage_error")
}
fn reauth() -> GatewayError {
    error(401, "siwc_reauth_required")
}
fn network() -> GatewayError {
    error(503, "siwc_proxy_unavailable")
}

fn read(p: &Path) -> Result<Option<Value>> {
    let meta = match fs::symlink_metadata(p) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(storage()),
    };
    if !meta.is_file() || meta.len() > 16 * 1024 * 1024 {
        return Err(storage());
    }
    let value: Value =
        serde_json::from_slice(&fs::read(p).map_err(|_| storage())?).map_err(|_| storage())?;
    if !value.is_object() {
        return Err(storage());
    }
    Ok(Some(value))
}

fn save(p: &Path, v: &Value) -> Result<()> {
    let parent = p.parent().ok_or_else(storage)?;
    let tmp = parent.join(format!(".siwc-{}.tmp", Uuid::new_v4()));
    let mut file = fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(&tmp)
        .map_err(|_| storage())?;
    let result = (|| -> std::io::Result<()> {
        serde_json::to_writer(&mut file, v)?;
        file.flush()?;
        file.sync_all()?;
        fs::rename(&tmp, p)?;
        fs::File::open(parent)?.sync_all()
    })();
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    result.map_err(|_| storage())
}

fn claims(token: &Value) -> Value {
    token
        .as_str()
        .and_then(|s| s.split('.').nth(1))
        .and_then(|s| B64.decode(s).ok())
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

pub struct Slot {
    dir: PathBuf,
    id: String,
}
impl Slot {
    pub fn new(root: &Path, id: &str) -> Result<Self> {
        if id.is_empty()
            || matches!(id, "." | "..")
            || !id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
        {
            return Err(error(400, "invalid_vm_id"));
        }
        let dir = root.join("vms").join(id);
        if dir.is_symlink() {
            return Err(storage());
        }
        Ok(Self {
            dir,
            id: id.to_owned(),
        })
    }
    fn path(&self) -> PathBuf {
        self.dir.join("codex-siwc.json")
    }
    pub fn record(&self) -> Result<Option<Value>> {
        read(&self.path())
    }
    fn account(&self) -> Result<Value> {
        Ok(
            read(&self.dir.join("codex-credentials.json"))?.ok_or_else(reauth)?["accounts"][0]
                .clone(),
        )
    }
    pub fn oauth_presence(&self) -> Result<Value> {
        let a = self.account()?;
        let expiry = claims(&a["access_token"])["exp"]
            .as_i64()
            .and_then(|s| s.checked_mul(1000));
        Ok(
            json!({"has_access":nonempty(&a["access_token"]),"has_refresh":nonempty(&a["refresh_token"]),"access_expires_at":expiry}),
        )
    }
    fn owner(&self) -> Result<Value> {
        let a = self.account()?;
        let id = claims(&a["id_token"]);
        let token = claims(&a["access_token"]);
        let sub = id["sub"]
            .as_str()
            .or_else(|| token["sub"].as_str())
            .filter(|s| !s.is_empty())
            .ok_or_else(reauth)?;
        let auth = "https://api.openai.com/auth";
        let ws = token[auth]["chatgpt_account_id"]
            .as_str()
            .or_else(|| id[auth]["chatgpt_account_id"].as_str())
            .or_else(|| a["chatgpt_account_id"].as_str())
            .filter(|s| !s.starts_with("user-"))
            .unwrap_or_default();
        Ok(json!({"subject":sub,"workspace":ws}))
    }
    fn ensure_owner(&self, r: &Value) -> Result<()> {
        if self.owner()? != r["owner"] {
            return Err(reauth());
        }
        Ok(())
    }
    fn lock(&self) -> Result<fs::File> {
        let file = fs::File::open(&self.dir).map_err(|_| storage())?;
        file.try_lock().map_err(|_| error(409, "siwc_busy"))?;
        Ok(file)
    }
    fn update(&self, old: &Value, patch: &Value) -> Result<Value> {
        let _lock = self.lock()?;
        let mut current = self.record()?.ok_or_else(reauth)?;
        if current["revision"] != old["revision"]
            || current["refresh_token"] != old["refresh_token"]
            || current["owner"] != old["owner"]
        {
            return Err(error(409, "siwc_account_changed"));
        }
        self.ensure_owner(&current)?;
        current
            .as_object_mut()
            .ok_or_else(storage)?
            .extend(patch.as_object().ok_or_else(storage)?.clone());
        save(&self.path(), &current)?;
        Ok(current)
    }
    /// Only affect the live scheduler projection. A rejected SIWC grant must
    /// not borrow the separate Codex OAuth identity or change a manual hold.
    pub fn project_admission(&self, vm: &mut Value) {
        let blocked = match self.record() {
            Ok(Some(r)) if r["enabled"] == true => {
                self.ensure_owner(&r).is_err()
                    || !nonempty(&r["client_id"])
                    || r["state"] == "unbound"
                    || !(valid(&r) || can_renew(&r) && refresh_at(&r) <= now())
            }
            Ok(_) => false,
            Err(_) => true,
        };
        if blocked {
            block_unavailable(vm);
        }
    }

    pub fn view(&self) -> Result<Value> {
        let Some(r) = self.record()? else {
            return Ok(Value::Null);
        };
        let bound =
            self.ensure_owner(&r).is_ok() && nonempty(&r["client_id"]) && r["state"] != "unbound";
        let access = bound && valid(&r);
        let renewable = bound && can_renew(&r);
        let due = renewable.then(|| refresh_at(&r));
        let status = if r["enabled"] == true && (!bound || !access && !renewable) {
            "reauth_required"
        } else if !bound {
            "unbound"
        } else if r["state"] == "ready" && r["retry_at"].as_i64().unwrap_or_default() > now() {
            "refresh_backoff"
        } else if !access && renewable && due.is_some_and(|d| d > now()) {
            "waiting_refresh"
        } else {
            r["state"].as_str().unwrap_or("unbound")
        };
        let failure = &r["last_refresh_error"];
        let models =
            r["models"].as_array().filter(|_| bound).map(|items| {
                items.iter().map(|m|json!({
            "id":m["id"],"name":m["name"],"visible":m["visible"],"catalog":m["catalog"]
        })).collect::<Vec<_>>()
            });
        Ok(
            json!({"bound":bound,"enabled":r["enabled"]==true,"status":status,
            "access_valid":access,"renewable":renewable,"expires_at":bound.then(||r["expires_at"].clone()),
            "dispatch_ready": access || due.is_some_and(|d|d<=now()),"next_refresh_at":due,
            "has_token":access || renewable,"has_refresh":renewable,"renewal_verified":bound && r["last_refresh_success_at"].is_number(),
            "last_refresh_success_at":r["last_refresh_success_at"],"models":models,"models_fetched_at":r["models_fetched_at"],
            "recovery_state":if r["state"]=="refresh_outcome_unknown"{"refresh_outcome_unknown"}else{status},
            "last_refresh_error":failure.is_object().then(||json!({"at":failure["at"],"stage":failure["stage"],"outcome_unknown":failure["outcome_unknown"]}))}),
        )
    }
    pub fn set_enabled(&self, enabled: bool) -> Result<Value> {
        let _lock = self.lock()?;
        let mut r = self.record()?.ok_or_else(reauth)?;
        if enabled {
            self.ensure_owner(&r)?;
            if !valid(&r) && !can_renew(&r) {
                return Err(reauth());
            }
        }
        r["enabled"] = json!(enabled);
        save(&self.path(), &r)?;
        self.view()
    }
    pub fn unbind(&self) -> Result<Value> {
        let _lock = self.lock()?;
        if let Some(r) = self.record()? {
            save(
                &self.path(),
                &json!({"enabled":false,"host_id":r["host_id"],"state":"unbound"}),
            )?;
        }
        cancel(self, None);
        self.view()
    }
    pub async fn access(&self, client: &reqwest::Client, active: bool) -> Result<Value> {
        let mut r = self.record()?.ok_or_else(reauth)?;
        self.ensure_owner(&r)?;
        if active && can_renew(&r) && refresh_at(&r) <= now() {
            // A live refresh owns its pending receipt until it completes. Another
            // request must not interpret that marker as a crashed exchange.
            use std::sync::{Arc, LazyLock, Weak};
            type Gate = tokio::sync::Mutex<()>;
            static GATES: LazyLock<
                parking_lot::Mutex<std::collections::HashMap<PathBuf, Weak<Gate>>>,
            > = LazyLock::new(Default::default);
            let gate = {
                let mut gates = GATES.lock();
                gates.retain(|_, v| v.strong_count() > 0);
                let entry = gates.entry(self.dir.clone()).or_default();
                entry.upgrade().unwrap_or_else(|| {
                    let gate = Arc::new(Gate::new(()));
                    *entry = Arc::downgrade(&gate);
                    gate
                })
            };
            let _guard = gate.lock().await;
            let latest = self.record()?.ok_or_else(reauth)?;
            self.ensure_owner(&latest)?;
            if latest["revision"] != r["revision"] || latest["owner"] != r["owner"] {
                return Err(error(409, "siwc_account_changed"));
            }
            r = if can_renew(&latest) && refresh_at(&latest) <= now() {
                journal::renew(self, &latest, client).await?
            } else {
                latest
            };
        }
        if !valid(&r) {
            return Err(reauth());
        }
        Ok(r)
    }
    pub(crate) fn model(
        &self,
        r: &Value,
        model: &str,
        fresh: bool,
    ) -> Option<std::result::Result<Value, ()>> {
        if self.ensure_owner(r).is_err() {
            return Some(Err(()));
        }
        if fresh
            && now().saturating_sub(r["models_fetched_at"].as_i64().unwrap_or_default()) >= 600_000
        {
            return None;
        }
        let mut item = r["models"]
            .as_array()?
            .iter()
            .find(|v| v["id"] == model)
            .cloned()
            .ok_or(());
        if let Ok(ref mut row) = item {
            row["siwc"] = json!(true);
        }
        Some(item)
    }
    pub async fn refresh_models(&self, client: &reqwest::Client, active: bool) -> Result<Value> {
        let r = self.access(client, active).await?;
        let response = client
            .get(format!("{RESOURCE}/models"))
            .bearer_auth(r["access_token"].as_str().ok_or_else(reauth)?)
            .timeout(Duration::from_secs(15))
            .send()
            .await
            .map_err(|_| network())?;
        if response.status() == 401 {
            self.update(&r, &json!({"access_rejected":true}))?;
            return Err(reauth());
        }
        let data: Value = response
            .error_for_status()
            .map_err(|_| network())?
            .json()
            .await
            .map_err(|_| network())?;
        let rows: Vec<_> = data["models"]
            .as_array()
            .ok_or_else(network)?
            .iter()
            .filter_map(catalog::row)
            .collect();
        if rows.is_empty() {
            return Err(error(503, "siwc_catalog_unavailable"));
        }
        let patch = json!({"models":rows,"models_fetched_at":now()});
        if patch.to_string().len() > 12 * 1024 * 1024 {
            return Err(error(503, "siwc_catalog_unavailable"));
        }
        self.update(&r, &patch)?;
        self.view()
    }
}
pub fn client(proxy: Option<&str>) -> Result<reqwest::Client> {
    let p = proxy.ok_or_else(|| error(503, "siwc_proxy_required"))?;
    let builder = reqwest::Client::builder().no_proxy();
    let builder = if p.is_empty() {
        builder
    } else {
        builder.proxy(reqwest::Proxy::all(p).map_err(|_| network())?)
    };
    let builder = builder
        .user_agent("vm2api")
        .https_only(true)
        .http1_only()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(12))
        .retry(reqwest::retry::never());
    builder.build().map_err(|_| network())
}
pub fn block_unavailable(vm: &mut Value) {
    if vm["schedulable"] != false {
        vm["schedulable"] = json!(false);
        vm["schedule_disabled_reason"] = json!("siwc_reauth_required");
    }
    if vm["unschedulable"].is_null() || vm["unschedulable"] == false {
        vm["unschedulable"] = json!({"reason":"siwc_reauth_required"});
    }
}
fn nonempty(v: &Value) -> bool {
    v.as_str().is_some_and(|s| !s.trim().is_empty())
}
fn valid(r: &Value) -> bool {
    nonempty(&r["access_token"])
        && r["access_rejected"] != true
        && r["state"] != "reauth_required"
        && r["expires_at"].as_i64().unwrap_or_default() > now()
}
fn can_renew(r: &Value) -> bool {
    nonempty(&r["client_id"])
        && nonempty(&r["refresh_token"])
        && matches!(
            r["state"].as_str(),
            Some("ready" | "refresh_pending" | "save_pending")
        )
}
fn refresh_at(r: &Value) -> i64 {
    let expiry = if valid(r) {
        r["expires_at"].as_i64().unwrap_or_default() - 300_000
    } else {
        0
    };
    expiry
        .max(r["earliest_refresh_at"].as_i64().unwrap_or_default())
        .max(r["retry_at"].as_i64().unwrap_or_default())
}
