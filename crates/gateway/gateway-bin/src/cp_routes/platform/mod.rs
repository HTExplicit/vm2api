//! Account-managed Platform keys retain their original (slot, account) binding.
//! They must never become unscoped API-direct subkeys after an upgrade.
use super::{
    CpRoutesState,
    vm_codex::{LoadedCodexSlot, codex_maint_exclusive, load_codex_slot},
};
use axum::{
    Extension,
    body::Body,
    response::Response,
    routing::{MethodRouter, delete, get, patch, post, put},
};
use http::StatusCode;
use serde_json::{Value, json};
use std::sync::Arc;
use uuid::Uuid;
use vm2_panel::{
    acl::PanelRole,
    auth::AuthContext,
    body::read_json_body_or_empty,
    handlers::RequestMeta,
    response::{json as reply, ok},
    routes::spec::Method,
    state::PanelState,
};
pub(crate) mod billing;
mod promo;

const DB: &str = "platform_store_unavailable";
const INVALID: &str = "api_account_changed";
const MISSING: &str = "api_key_required";
type Result<T> = std::result::Result<T, &'static str>;

pub fn handlers() -> Vec<(Method, &'static str, MethodRouter<PanelState>)> {
    vec![
        (Method::Get, "/api/panel/openai-apikey", get(handle)),
        (Method::Post, "/api/panel/openai-apikey/batch", post(handle)),
        (Method::Get, "/api/panel/vms/:id/openai-api", get(handle)),
        (
            Method::Get,
            "/api/panel/vms/:id/openai-api/key",
            get(handle),
        ),
        (
            Method::Put,
            "/api/panel/vms/:id/openai-api/key",
            put(handle),
        ),
        (
            Method::Delete,
            "/api/panel/vms/:id/openai-api/key",
            delete(handle),
        ),
        (
            Method::Patch,
            "/api/panel/vms/:id/openai-api/enabled",
            patch(handle),
        ),
        (
            Method::Post,
            "/api/panel/vms/:id/openai-api/resume",
            post(handle),
        ),
        (
            Method::Post,
            "/api/panel/vms/:id/openai-api/preview",
            post(handle),
        ),
        (
            Method::Post,
            "/api/panel/vms/:id/openai-api/claim",
            post(handle),
        ),
        (
            Method::Post,
            "/api/panel/vms/:id/openai-api/refresh",
            post(handle),
        ),
    ]
}
fn account(cp: &CpRoutesState, id: &str) -> Result<LoadedCodexSlot> {
    if !vm2_slot::vm_file::is_valid_vm_id(id) {
        return Err(INVALID);
    }
    let vm = load_codex_slot(cp, id).map_err(|_| INVALID)?;
    if vm.account_id.is_empty() || vm.account_id.starts_with("user-") {
        return Err(INVALID);
    }
    Ok(vm)
}
fn parse(v: &Value) -> Value {
    v.as_str()
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_default()
}
fn pro(vm: &Value) -> bool {
    let plan = vm["codex"]["plan_type"]
        .as_str()
        .or_else(|| vm["plan_type"].as_str())
        .unwrap_or_default()
        .to_ascii_lowercase()
        .replace(['-', '_', ' '], "");
    matches!(plan.as_str(), "pro" | "prolite" | "promax" | "proultra")
}
fn to_view(id: &str, vm: &LoadedCodexSlot, mut data: Value) -> Value {
    let v = &vm.vm;
    let bound = data["key_id"].is_string();
    let enabled = data["enabled"] == 1;
    let state = if !bound {
        None
    } else if !enabled {
        Some("disabled")
    } else if data["call_error_json"].is_string() {
        Some("invalid_key")
    } else if data["disabled"] == 1 {
        Some("upstream_disabled")
    } else if crate::cp_routes::vm_codex::bound_exit(v).is_none() {
        Some("proxy_missing")
    } else if data["cooling"] == true {
        Some("rate_limited")
    } else {
        Some("ready")
    };
    let p = &v["proxy"];
    let mut item = json!({"vm_id":id,"account_id":vm.account_id,"slot_name":v["name"].as_str().unwrap_or(id),
        "email":v["codex"]["email"].as_str().or_else(||v["email"].as_str()).unwrap_or_default(),
        "proxy":{"id":p["id"],"name":p["name"].as_str().unwrap_or_default(),"available":crate::cp_routes::vm_codex::bound_exit(v).is_some()},
        "pro_eligible":pro(v),"enabled":enabled,"has_key":bound,"call_status":state,"call_error":parse(&data["call_error_json"]),
        "claim_status":data["claim_status"].as_str().unwrap_or("unknown"),"setup_status":data["setup_status"].as_str().unwrap_or("idle"),
        "offer":parse(&data["offer_json"]),"benefit":parse(&data["benefit_json"]),"destinations":parse(&data["destinations_json"]),
        "grants":parse(&data["grants_json"]),"today_requests":data["today_requests"].as_i64().unwrap_or_default(),
        "today_cost":data["today_cost"],"last_used_at":data["last_used_at"]});
    for k in [
        "ineligibility_reason",
        "offer_checked_at",
        "link_checked_at",
        "organization_id",
        "organization_name",
        "key_id",
        "endpoint_id",
        "key_prefix",
        "key_suffix",
        "balance",
        "paid_balance",
        "balance_checked_at",
        "balance_error",
        "next_expiring_at",
        "next_expiring_amount",
        "cooldown_until",
        "last_error",
    ] {
        item[k] = data.get_mut(k).map(Value::take).unwrap_or_default();
    }
    item
}
async fn rows(
    cp: &CpRoutesState,
    tz: &str,
) -> Result<std::collections::HashMap<(String, String), Value>> {
    let c = cp.vm2_store.db().hot().await.map_err(|_| DB)?;
    let records=c.query("WITH zone AS (SELECT coalesce((SELECT name FROM pg_timezone_names WHERE name=$1),'UTC') AS tz)
        SELECT a.vm_id,a.account_id,to_jsonb(a)-'storage_state_enc'-'fingerprint_json'-'key_id' ||
        jsonb_build_object('key_id',k.id,'endpoint_id',k.endpoint_id,'disabled',k.disabled,'cooldown_until',k.cooldown_until,
            'cooling', NULLIF(k.cooldown_until,'')::timestamptz>now(),'organization_name',o.display_name,'balance',o.balance,
            'paid_balance',o.paid_balance,'balance_checked_at',o.balance_checked_at,'balance_error',o.balance_error,
            'grants_json',o.grants_json,'next_expiring_at',o.next_expiring_at,'next_expiring_amount',o.next_expiring_amount,
            'today_requests',stats.requests,'today_cost',stats.cost,'last_used_at',stats.last_used)::jsonb AS view,
        k.api_key
        FROM openai_api_accounts a LEFT JOIN openai_api_orgs o ON o.organization_id=a.organization_id
        LEFT JOIN api_endpoint_keys k ON k.id=a.key_id AND k.source_vm_id=a.vm_id AND k.source_account_id=a.account_id
        CROSS JOIN zone
        LEFT JOIN LATERAL (SELECT count(*) requests,sum(total_cost) cost,max(created_at) last_used FROM usage_logs
          WHERE source_account_id=a.account_id AND source_vm_id=a.vm_id AND created_at>=to_char((date_trunc('day',now() AT TIME ZONE zone.tz) AT TIME ZONE zone.tz) AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')) stats ON true",
        &[&tz]).await.map_err(|_|DB)?;
    let mut out = std::collections::HashMap::new();
    for row in records {
        let mut v: Value = row.get(2);
        if let Some(secret) = cp
            .vm2_store
            .secret()
            .maybe_decrypt(row.get(3))
            .map_err(|_| DB)?
            && secret.is_ascii()
            && secret.len() > 16
        {
            v["key_prefix"] = json!(&secret[..12]);
            v["key_suffix"] = json!(&secret[secret.len() - 4..]);
        }
        out.insert((row.get(0), row.get(1)), v);
    }
    Ok(out)
}

async fn modify(
    cp: &CpRoutesState,
    id: &str,
    expected: &str,
    action: &str,
    body: &Value,
) -> Result<Value> {
    let vm = account(cp, id)?;
    if vm.account_id != expected {
        return Err(INVALID);
    }
    if action == "refresh_balance" {
        return billing::refresh(cp, id, &vm).await;
    }
    if matches!(action, "claim" | "preview" | "refresh") {
        return promo::run(cp, id, &vm, action, body).await;
    }
    let mut c = cp.vm2_store.db().write().await.map_err(|_| DB)?;
    let tx = c.transaction().await.map_err(|_| DB)?;
    let row=tx.query_opt("SELECT key_id,claim_status,organization_id FROM openai_api_accounts WHERE vm_id=$1 AND account_id=$2 FOR UPDATE",&[&id,&expected]).await.map_err(|_|DB)?.ok_or(INVALID)?;
    let key_id: String = row.get(0);
    let linked=tx.query_opt("SELECT api_key,endpoint_id FROM api_endpoint_keys WHERE id=$1 AND source_vm_id=$2 AND source_account_id=$3 FOR UPDATE",&[&key_id,&id,&expected]).await.map_err(|_|DB)?;
    if linked.is_none() && (!key_id.is_empty() || action != "save") {
        return Err(MISSING);
    }
    let now = CpRoutesState::now_iso();
    match action {
        "read" => {
            let value = cp
                .vm2_store
                .secret()
                .maybe_decrypt(linked.as_ref().and_then(|r| r.get(0)))
                .map_err(|_| DB)?
                .ok_or(MISSING)?;
            return Ok(json!({"api_key":value}));
        }
        "save" => {
            if !matches!(row.get::<_, &str>(1), "claimed" | "pending")
                || row.get::<_, &str>(2).is_empty()
            {
                return Err("api_promo_link_required");
            }
            let secret = body["api_key"]
                .as_str()
                .map(str::trim)
                .filter(|s| {
                    s.len() >= 4 && s.len() <= 4096 && s.bytes().all(|b| b.is_ascii_graphic())
                })
                .ok_or("invalid_api_key")?;
            if !cp.vm2_store.secret().enabled() {
                return Err(DB);
            }
            let encrypted = cp
                .vm2_store
                .secret()
                .maybe_encrypt(Some(secret))
                .ok_or(DB)?;
            let mut key = key_id.clone();
            if linked.is_some() {
                tx.execute("UPDATE api_endpoint_keys SET api_key=$2,disabled=0,cooldown_until=NULL WHERE id=$1",&[&key,&encrypted]).await.map_err(|_|DB)?;
            } else {
                let ep = Uuid::new_v4().to_string();
                key = Uuid::new_v4().to_string();
                if tx.query_opt("SELECT 1 FROM api_endpoint_keys WHERE source_vm_id=$1 AND source_account_id=$2 LIMIT 1",&[&id,&expected]).await.map_err(|_|DB)?.is_some(){return Err("platform_key_save_conflict")}
                tx.execute("INSERT INTO api_endpoints(id,name,kind,protocol,base_url,headers_json,body_policy,created_at,updated_at)
                    VALUES($1,'OpenAI API','openai','openai','https://api.openai.com/v1','{}','caller',$2,$2)",&[&ep,&now]).await.map_err(|_|DB)?;
                tx.execute("INSERT INTO api_endpoint_keys(id,endpoint_id,api_key,source_vm_id,source_account_id,created_at,proxy_url) VALUES($1,$2,$3,$4,$5,$6,'')",
                    &[&key,&ep,&encrypted,&id,&expected,&now]).await.map_err(|_|DB)?;
            }
            tx.execute("UPDATE openai_api_accounts SET key_id=$2,enabled=CASE WHEN key_id=$2 THEN enabled ELSE 1 END,setup_status='ready',call_error_json=NULL,last_error=NULL,updated_at=$3 WHERE account_id=$1",&[&expected,&key,&now]).await.map_err(|_|DB)?;
        }
        "resume" => {
            tx.execute(
                "UPDATE api_endpoint_keys SET disabled=0,cooldown_until=NULL WHERE id=$1",
                &[&key_id],
            )
            .await
            .map_err(|_| DB)?;
            tx.execute("UPDATE openai_api_accounts SET call_error_json=NULL,updated_at=$2 WHERE account_id=$1",&[&expected,&now]).await.map_err(|_|DB)?;
        }
        "enable" | "disable" => {
            let enabled = i32::from(action == "enable");
            tx.execute(
                "UPDATE openai_api_accounts SET enabled=$2,updated_at=$3 WHERE account_id=$1",
                &[&expected, &enabled, &now],
            )
            .await
            .map_err(|_| DB)?;
        }
        "delete" => {
            let ep: String = linked.as_ref().ok_or(MISSING)?.get(1);
            tx.execute("DELETE FROM api_endpoint_keys WHERE id=$1 AND source_vm_id=$2 AND source_account_id=$3",&[&key_id,&id,&expected]).await.map_err(|_|DB)?;
            tx.execute("UPDATE openai_api_accounts SET key_id='',enabled=0,setup_status='idle',call_error_json=NULL,updated_at=$2 WHERE account_id=$1",&[&expected,&now]).await.map_err(|_|DB)?;
            tx.execute("DELETE FROM api_endpoints WHERE id=$1 AND NOT EXISTS (SELECT 1 FROM api_endpoint_keys WHERE endpoint_id=$1) AND NOT EXISTS (SELECT 1 FROM api_endpoint_models WHERE endpoint_id=$1)",&[&ep]).await.map_err(|_|DB)?;
        }
        _ => return Err("invalid_action"),
    }
    if account(cp, id)?.account_id != expected {
        return Err(INVALID);
    }
    tx.commit().await.map_err(|_| DB)?;
    cp.gateway_store
        .runtime_view
        .refresh_api_endpoints_from_db()
        .await
        .map_err(|_| DB)?;
    cp.notify_topology_resync("platform", &["api_endpoints", "api_endpoint_keys", "vms"]);
    Ok(json!({"updated":true}))
}

async fn route(cp: &CpRoutesState, m: &RequestMeta, body: Value) -> Result<Value> {
    let query: std::collections::HashMap<_, _> =
        url::form_urlencoded::parse(m.search.trim_start_matches('?').as_bytes())
            .into_owned()
            .collect();
    let action = m.path.rsplit('/').next().unwrap_or_default();
    if action == "openai-apikey" || action == "openai-api" {
        let mut saved = rows(
            cp,
            query.get("timezone").map(String::as_str).unwrap_or("UTC"),
        )
        .await?;
        let mut items = Vec::new();
        let wanted = m.path.split('/').nth(4).unwrap_or_default();
        for id in vm2_slot::vm_file::list_slot_ids(&cp.vm_store.vms_dir()) {
            if action == "openai-api" && id != wanted {
                continue;
            }
            let Ok(vm) = account(cp, &id) else { continue };
            let v = to_view(
                &id,
                &vm,
                saved
                    .remove(&(id.clone(), vm.account_id.clone()))
                    .unwrap_or_default(),
            );
            if action == "openai-api" {
                return Ok(v);
            }
            if v["pro_eligible"] == true
                || v["has_key"] == true
                || matches!(v["claim_status"].as_str(), Some("claimed" | "pending"))
            {
                items.push(v)
            }
        }
        return if action == "openai-api" {
            Err(INVALID)
        } else {
            Ok(json!({"items":items}))
        };
    }
    if action == "batch" {
        let mode = body["action"]
            .as_str()
            .filter(|s| {
                matches!(
                    *s,
                    "enable" | "disable" | "delete" | "resume" | "refresh_balance"
                )
            })
            .ok_or("invalid_action")?;
        let mut results = vec![];
        for item in body["items"]
            .as_array()
            .filter(|a| a.len() <= 500)
            .ok_or("invalid_items")?
        {
            let id = item["vm_id"].as_str().unwrap_or_default();
            let account = item["account_id"].as_str().unwrap_or_default();
            let mut r = json!({"vm_id":id,"account_id":account,"status":"done"});
            if let Err(code) = modify(cp, id, account, mode, item).await {
                r["status"] = json!("error");
                r["error"] = json!({"code":code,"message":code});
            }
            results.push(r);
        }
        return Ok(json!({"results":results}));
    }
    let id = m.path.split('/').nth(4).ok_or(INVALID)?;
    let expected = body["account_id"]
        .as_str()
        .or_else(|| query.get("account_id").map(String::as_str))
        .ok_or(INVALID)?;
    let mode = match (action, m.method.as_str()) {
        ("key", "GET") => "read",
        ("key", "PUT") => "save",
        ("key", "DELETE") => "delete",
        ("enabled", "PATCH") => {
            if body["enabled"].as_bool().ok_or("invalid_action")? {
                "enable"
            } else {
                "disable"
            }
        }
        _ => action,
    };
    modify(cp, id, expected, mode, &body).await
}

async fn handle(
    Extension(cp): Extension<Arc<CpRoutesState>>,
    Extension(meta): Extension<RequestMeta>,
    Extension(auth): Extension<AuthContext>,
    body: Body,
) -> Response {
    if auth.identity().role != PanelRole::Admin {
        return reply(
            StatusCode::FORBIDDEN,
            &json!({"ok":false,"error":{"code":"forbidden"}}),
        );
    }
    if meta.method != "GET" && !codex_maint_exclusive(&cp) {
        return reply(
            StatusCode::SERVICE_UNAVAILABLE,
            &json!({"ok":false,"error":{"code":"not_leader"}}),
        );
    }
    let data = read_json_body_or_empty(body, 128 * 1024).await;
    let mut r = match route(&cp, &meta, data).await {
        Ok(data) => reply(StatusCode::OK, &ok(data)),
        Err(code) => reply(
            if code == DB {
                StatusCode::SERVICE_UNAVAILABLE
            } else {
                StatusCode::CONFLICT
            },
            &json!({"ok":false,"error":{"code":code,"message":code}}),
        ),
    };
    r.headers_mut()
        .insert("cache-control", http::HeaderValue::from_static("no-store"));
    r
}

pub(super) async fn has_binding(cp: &CpRoutesState, id: &str, expected: Option<&str>) -> bool {
    let Some(acc) = expected else { return false };
    if !account(cp, id).is_ok_and(|v| v.account_id == acc) {
        return false;
    }
    let Ok(c) = cp.vm2_store.db().hot().await else {
        return false;
    };
    c.query_opt(
        "SELECT 1 FROM openai_api_accounts a JOIN api_endpoint_keys k
        ON a.key_id=k.id AND a.vm_id=k.source_vm_id AND a.account_id=k.source_account_id
        WHERE a.vm_id=$1 AND a.account_id=$2",
        &[&id, &acc],
    )
    .await
    .is_ok_and(|r| r.is_some())
}
