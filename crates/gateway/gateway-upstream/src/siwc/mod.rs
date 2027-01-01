//! Sign in with ChatGPT grants. Keep the existing per-slot JSON format. A grant
//! never follows a VM ID across a change of the underlying OAuth account.
pub use crate::standalone_siwc::*;
pub mod auth;
mod bind;
mod catalog;
mod collaboration;
mod journal;
mod responses;
#[cfg(test)]
mod tests;
pub use bind::{cancel, finish, start};
pub use responses::WsConnection;
pub(crate) use responses::{TurnDiagnostics, WsTurn, dispatch};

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
pub const ISSUER: &str = "https://auth.openai.com";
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

#[derive(Clone)]
pub struct Slot {
    #[cfg(test)]
    test_issuer: Option<String>,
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
            #[cfg(test)]
            test_issuer: None,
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
    /// Only an explicit, empty unbind marker can coexist with a standalone login.
    pub fn has_binding(&self) -> Result<bool> {
        let Some(r) = self.record()? else {
            return Ok(false);
        };
        let empty = r["state"] == "unbound"
            && r["enabled"] == false
            && nonempty(&r["host_id"])
            && r.as_object().is_some_and(|fields| {
                fields
                    .keys()
                    .all(|k| matches!(k.as_str(), "enabled" | "state" | "host_id" | "revision"))
            });
        Ok(!empty)
    }

    fn unbound(host_id: &Value) -> Value {
        json!({"enabled":false,"host_id":host_id,"state":"unbound","revision":Uuid::new_v4().to_string()})
    }

    fn issuer(&self) -> &str {
        #[cfg(test)]
        if let Some(url) = &self.test_issuer {
            return url;
        }
        ISSUER
    }

    async fn keys(&self, http: &reqwest::Client) -> Result<auth::Keys> {
        auth::Keys::fetch(
            http.get(format!("{}/.well-known/jwks.json", self.issuer()))
                .timeout(Duration::from_secs(15)),
        )
        .await
        .map_err(|_| network())
    }

    fn account(&self) -> Result<Value> {
        Ok(
            read(&self.dir.join("codex-credentials.json"))?.ok_or_else(reauth)?["accounts"][0]
                .clone(),
        )
    }
    /// The ordinary OAuth partition has its own token-bound capability cache.
    /// A global policy sync must never populate it from a different account.
    pub fn native_catalog_due(&self, token: &str) -> bool {
        use sha2::{Digest, Sha256};
        let Ok(Some(cache)) = read(&self.dir.join("codex-persistent.json")) else {
            return true;
        };
        let age = now().saturating_sub(cache["fetched_at"].as_i64().unwrap_or_default());
        !(0..600_000).contains(&age)
            || cache["binding"] != hex::encode(Sha256::digest(token.as_bytes()))
    }

    pub fn save_native_catalog(&self, token: &str, payload: &Value) -> Result<()> {
        use sha2::{Digest, Sha256};
        let rows: Vec<_> = payload["models"]
            .as_array()
            .ok_or_else(network)?
            .iter()
            .filter_map(catalog::row)
            .collect();
        if rows.is_empty() || token.is_empty() {
            return Err(error(503, "persistent_catalog_unavailable"));
        }
        let cache = json!({"models":rows,"fetched_at":now(),"binding":hex::encode(Sha256::digest(token.as_bytes()))});
        if cache.to_string().len() > 12 * 1024 * 1024 {
            return Err(error(503, "persistent_catalog_unavailable"));
        }
        let _lock = self.lock()?;
        if self.account()?["access_token"] != token
            || self.record()?.is_some_and(|r| r["enabled"] == true)
        {
            return Err(error(409, "siwc_account_changed"));
        }
        save(&self.dir.join("codex-persistent.json"), &cache)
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
            "last_refresh_error":journal::public_error(&r["last_refresh_error"])}),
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
            save(&self.path(), &Self::unbound(&r["host_id"]))?;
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
            let guard = gate.lock_owned().await;
            let latest = self.record()?.ok_or_else(reauth)?;
            self.ensure_owner(&latest)?;
            if latest["revision"] != r["revision"] || latest["owner"] != r["owner"] {
                return Err(error(409, "siwc_account_changed"));
            }
            r = if can_renew(&latest) && refresh_at(&latest) <= now() {
                let (slot, client) = (self.clone(), client.clone());
                // Keep the gate until the rotated grant is durable, even on caller disconnect.
                tokio::spawn(async move {
                    let _guard = guard;
                    journal::renew(&slot, &latest, &client).await
                })
                .await
                .map_err(|_| storage())??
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
        Self::catalog_model(r, model, fresh)
    }

    // Only use with a record already verified by access() or ensure_owner().
    fn catalog_model(
        r: &Value,
        model: &str,
        fresh: bool,
    ) -> Option<std::result::Result<Value, ()>> {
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
        let expires = r["expires_at"].as_i64().unwrap_or_default();
        let due = expires.saturating_sub(300_000);
        // A capped session may return a successful exchange whose new access
        // token is already inside the lead window. Anchor to the saved success
        // (never to the time of this check, which would postpone it forever).
        match r["last_refresh_success_at"].as_i64() {
            Some(last) if last >= due && last < expires => {
                let remaining = expires - last;
                last + (remaining / 2).max(30_000).min(remaining)
            }
            _ => due,
        }
    } else {
        0
    };
    expiry
        .max(r["earliest_refresh_at"].as_i64().unwrap_or_default())
        .max(r["retry_at"].as_i64().unwrap_or_default())
}

#[test]
fn short_grant_renewal_backs_off_until_half_life_without_delaying_rejections() {
    let last = now();
    let mut r = json!({"access_token":"example", "last_refresh_success_at":last, "expires_at":last+240_000});
    assert_eq!(refresh_at(&r), last + 120_000);
    r["earliest_refresh_at"] = json!(last + 150_000);
    assert_eq!(refresh_at(&r), last + 150_000);
    r["earliest_refresh_at"] = Value::Null;
    r["expires_at"] = json!(last + 45_000);
    assert_eq!(refresh_at(&r), last + 30_000);
    r["expires_at"] = json!(last + 12_000);
    assert_eq!(refresh_at(&r), last + 12_000);
    r["access_rejected"] = json!(true);
    assert!(refresh_at(&r) <= last);
    r["access_rejected"] = json!(false);
    r["expires_at"] = json!(last + 3_600_000);
    assert_eq!(refresh_at(&r), last + 3_300_000);
}

#[test]
fn native_catalog_is_atomic_and_does_not_cross_grant_or_partition() {
    let dir = std::env::temp_dir().join(format!("vm2api-catalog-{}", Uuid::new_v4()));
    let slot = Slot::new(&dir, "test").unwrap();
    fs::create_dir_all(&slot.dir).unwrap();
    let credentials = slot.dir.join("codex-credentials.json");
    save(
        &credentials,
        &json!({"accounts":[{"access_token":"sample"}]}),
    )
    .unwrap();
    let catalog = json!({"models":[{"slug":"fixture","visibility":"list","supported_in_api":true,
        "supported_reasoning_levels":[{"effort":"persistent"}],
        "model_messages":{"persistent_instructions":"continue","persistent_turn_budget":{"budget_seconds":900,"instructions":"budget","deadline_template":"{{deadline}}"}}}]});
    assert!(slot.native_catalog_due("sample"));
    slot.save_native_catalog("sample", &catalog).unwrap();
    assert!(!slot.native_catalog_due("sample"));
    let path = slot.dir.join("codex-persistent.json");
    let cache = read(&path).unwrap().unwrap();
    assert!(!cache.to_string().contains("sample"));
    assert!(crate::codex_uds::profile(&cache["models"][0], "fixture").is_some());
    assert!(
        slot.save_native_catalog("sample", &json!({"models":[]}))
            .is_err()
    );
    save(
        &credentials,
        &json!({"accounts":[{"access_token":"replacement"}]}),
    )
    .unwrap();
    assert!(slot.native_catalog_due("replacement"));
    assert!(slot.save_native_catalog("sample", &catalog).is_err());
    save(&slot.path(), &json!({"enabled":true})).unwrap();
    assert!(slot.save_native_catalog("replacement", &catalog).is_err());
    assert_eq!(read(&path).unwrap().unwrap(), cache);
    fs::remove_dir_all(dir).unwrap();
}
