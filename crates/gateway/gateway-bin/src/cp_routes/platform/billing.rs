//! Refresh only an existing, encrypted session for the same slot and organization.
//! No request may fall back to a host connection or follow a redirect.
use super::*;
use std::sync::Weak;
use std::time::Duration;
const LOGIN: &str = "platform_login_required";
const BALANCE: &str = "platform_balance_missing";
const URL: &str = "https://api.openai.com/v1/dashboard/billing/credit_grants";

fn amount(v: &Value) -> Option<String> {
    let s = if let Some(s) = v.as_str() {
        s.to_owned()
    } else if v.is_number() {
        v.to_string()
    } else {
        return None;
    };
    let unsigned = s.strip_prefix('-').unwrap_or(&s);
    let mut parts = unsigned.split('.');
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    if !digits(parts.next()?) || parts.next().is_some_and(|p| !digits(p)) || parts.next().is_some()
    {
        return None;
    }
    Some(s)
}
pub(super) async fn refresh(cp: &CpRoutesState, id: &str, vm: &LoadedCodexSlot) -> Result<Value> {
    let acc = &vm.account_id;
    let c = cp.vm2_store.db().hot().await.map_err(|_| DB)?;
    let row=c.query_opt("SELECT a.organization_id,b.billing_session_enc FROM openai_api_accounts a
        JOIN slot_browser_profiles b ON b.vm_id=a.vm_id AND b.account_id=a.account_id
        JOIN api_endpoint_keys k ON k.id=a.key_id AND k.source_vm_id=a.vm_id AND k.source_account_id=a.account_id
        WHERE a.vm_id=$1 AND a.account_id=$2 AND a.organization_id<>''",&[&id,acc]).await.map_err(|_|DB)?.ok_or(LOGIN)?;
    drop(c);
    let org: String = row.get(0);
    let raw = cp
        .vm2_store
        .secret()
        .maybe_decrypt(row.get(1))
        .map_err(|_| LOGIN)?
        .ok_or(LOGIN)?;
    let session: Value = serde_json::from_str(&raw).map_err(|_| LOGIN)?;
    if session["organization_id"] != org {
        return Err(LOGIN);
    }
    let headers = &session["headers"];
    let mut req =
        gateway_upstream::siwc::client(crate::cp_routes::vm_codex::bound_exit(&vm.vm).as_deref())
            .map_err(|_| "proxy_required")?
            .get(URL)
            .header("openai-organization", &org)
            .timeout(Duration::from_secs(30));
    for field in [
        "authorization",
        "user-agent",
        "accept-language",
        "accept",
        "origin",
        "referer",
    ] {
        if let Some(value) = headers[field].as_str().filter(|s| !s.is_empty()) {
            req = req.header(field, value);
        } else if matches!(field, "authorization" | "user-agent") {
            return Err(LOGIN);
        }
    }
    let response = req.send().await.map_err(|_| "billing_network_error")?;
    if response.status() == 401 {
        return Err(LOGIN);
    }
    if response.status() != 200 {
        return Err("billing_http_error");
    }
    let data: Value = response.json().await.map_err(|_| BALANCE)?;
    let total = amount(&data["total_available"]).ok_or(BALANCE)?;
    let paid = amount(&data["total_paid_available"]);
    let current = account(cp, id)?;
    if &current.account_id != acc
        || crate::cp_routes::vm_codex::bound_exit(&current.vm)
            != crate::cp_routes::vm_codex::bound_exit(&vm.vm)
    {
        return Err(INVALID);
    }
    let now = CpRoutesState::now_iso();
    let db = cp.vm2_store.db().write().await.map_err(|_| DB)?;
    let n=db.execute("UPDATE openai_api_orgs o SET balance=$2,paid_balance=$3,balance_checked_at=$4,updated_at=$4,balance_error=NULL
       WHERE o.organization_id=$1 AND EXISTS(SELECT 1 FROM openai_api_accounts a WHERE a.organization_id=o.organization_id AND a.vm_id=$5 AND a.account_id=$6)",
       &[&org,&total,&paid,&now,&id,acc]).await.map_err(|_|DB)?;
    if n != 1 {
        return Err(INVALID);
    }
    Ok(json!({"balance":total,"paid_balance":paid,"balance_checked_at":now}))
}

pub(crate) fn maintain(weak: Weak<CpRoutesState>) {
    tokio::spawn(async move {
        let mut retries = std::collections::HashMap::<String, i64>::new();
        loop {
            tokio::time::sleep(Duration::from_secs(60)).await;
            let Some(cp) = weak.upgrade() else { break };
            if !codex_maint_exclusive(&cp) {
                continue;
            }
            let minutes = cp.routing.current()["openai_api"]["balance_refresh_interval_minutes"]
                .as_i64()
                .unwrap_or(10);
            if !(1..=1440).contains(&minutes) {
                continue;
            }
            let Ok(c) = cp.vm2_store.db().hot().await else {
                continue;
            };
            let Ok(list)=c.query("SELECT DISTINCT ON (a.organization_id) a.vm_id,a.account_id,a.organization_id
                FROM openai_api_accounts a JOIN openai_api_orgs o ON o.organization_id=a.organization_id
                JOIN slot_browser_profiles b ON b.vm_id=a.vm_id AND b.account_id=a.account_id
                WHERE a.key_id<>'' AND b.billing_session_enc IS NOT NULL AND a.organization_id<>''
                AND (o.balance_checked_at IS NULL OR NULLIF(o.balance_checked_at,'')::timestamptz < now() - ($1::bigint * interval '1 minute'))
                ORDER BY a.organization_id,a.updated_at DESC",&[&minutes]).await else{continue};
            drop(c);
            retries.retain(|_, t| *t > CpRoutesState::now_ms());
            for row in list {
                if !codex_maint_exclusive(&cp) {
                    break;
                }
                let id: &str = row.get(0);
                let org: &str = row.get(2);
                if retries.contains_key(org) {
                    continue;
                }
                let Ok(vm) = account(&cp, id) else { continue };
                if vm.account_id != row.get::<_, &str>(1)
                    || matches!(vm.vm["status"].as_str(), Some("disabled" | "stopped"))
                    || vm.vm["runtime"]["stopped"] == true
                {
                    continue;
                }
                if refresh(&cp, id, &vm).await.is_err() {
                    retries.insert(org.to_owned(), CpRoutesState::now_ms() + minutes * 60_000);
                }
            }
        }
    });
}
