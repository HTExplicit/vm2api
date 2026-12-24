//! Explicit administrator operations only. The operation ID is saved before
//! the link request so a timeout can never cause a second independent claim.
use super::*;
use std::time::Duration;
const FAILED: &str = "api_promo_upstream";
struct Session<'a> {
    cp: &'a CpRoutesState,
    vm: &'a LoadedCodexSlot,
    id: &'a str,
    client: reqwest::Client,
    headers: http::HeaderMap,
    seq: u64,
}
impl Session<'_> {
    fn check(&self) -> Result<()> {
        let v = account(self.cp, self.id)?;
        if v.account_id != self.vm.account_id
            || crate::cp_routes::vm_codex::bound_exit(&v.vm)
                != crate::cp_routes::vm_codex::bound_exit(&self.vm.vm)
        {
            return Err(INVALID);
        }
        Ok(())
    }
    async fn call(&mut self, method: &str, params: Value) -> Result<Value> {
        self.check()?;
        let mut body = json!({"jsonrpc":"2.0","method":method});
        if !params.is_null() {
            self.seq += 1;
            body["id"] = json!(self.seq);
            body["params"] = params;
        }
        let res = self
            .client
            .post("https://chatgpt.com/backend-api/product-account-links/mcp")
            .headers(self.headers.clone())
            .header("accept", "application/json, text/event-stream")
            .header("chatgpt-account-id", &self.vm.account_id)
            .bearer_auth(&self.vm.access)
            .timeout(Duration::from_secs(20))
            .json(&body)
            .send()
            .await
            .and_then(reqwest::Response::error_for_status)
            .map_err(|_| FAILED)?;
        if method == "notifications/initialized" {
            return Ok(Value::Null);
        }
        if method == "initialize"
            && let Some(s) = res.headers().get("mcp-session-id")
        {
            self.headers.insert("mcp-session-id", s.clone());
        }
        let raw = res.text().await.map_err(|_| FAILED)?;
        let result = serde_json::from_str::<Value>(&raw)
            .ok()
            .or_else(|| {
                raw.lines()
                    .filter_map(|line| {
                        serde_json::from_str::<Value>(line.strip_prefix("data:")?.trim()).ok()
                    })
                    .find(|v| v["id"] == self.seq)
            })
            .ok_or(FAILED)?;
        if result["id"] != self.seq
            || !result["result"].is_object()
            || result["result"]["isError"] == true
        {
            return Err(FAILED);
        }
        let result = &result["result"];
        if method == "initialize" {
            self.headers.insert(
                "mcp-protocol-version",
                http::HeaderValue::from_str(
                    result["protocolVersion"].as_str().unwrap_or("2025-03-26"),
                )
                .map_err(|_| FAILED)?,
            );
            return Ok(Value::Null);
        }
        if result["structuredContent"].is_object() {
            return Ok(result["structuredContent"].clone());
        }
        result["content"]
            .as_array()
            .and_then(|a| a.iter().find(|e| e["type"] == "text"))
            .and_then(|e| e["text"].as_str())
            .and_then(|t| serde_json::from_str(t).ok())
            .ok_or(FAILED)
    }
    async fn tool(&mut self, name: &str, args: Value) -> Result<Value> {
        self.call("tools/call", json!({"name":name,"arguments":args}))
            .await
    }
}
pub(super) async fn run(
    cp: &CpRoutesState,
    id: &str,
    vm: &LoadedCodexSlot,
    action: &str,
    body: &Value,
) -> Result<Value> {
    if vm.access.is_empty() {
        return Err("no_access_token");
    }
    if action != "refresh" && !pro(&vm.vm) {
        return Err("api_promo_pro_required");
    }
    let client =
        gateway_upstream::siwc::client(crate::cp_routes::vm_codex::bound_exit(&vm.vm).as_deref())
            .map_err(|_| "proxy_required")?;
    let mut m = Session {
        cp,
        vm,
        id,
        client,
        headers: http::HeaderMap::new(),
        seq: 0,
    };
    let acc = &vm.account_id;
    let c = cp.vm2_store.db().hot().await.map_err(|_| DB)?;
    let previous=c.query_opt("SELECT claim_status,operation_id,destination_account_id FROM openai_api_accounts WHERE vm_id=$1 AND account_id=$2",&[&id,acc]).await.map_err(|_|DB)?;
    drop(c);
    let status = previous
        .as_ref()
        .map(|r| r.get::<_, &str>(0))
        .unwrap_or("unknown");
    let op = previous
        .as_ref()
        .and_then(|r| r.get::<_, Option<String>>(1))
        .filter(|s| !s.is_empty());
    let prior = previous
        .as_ref()
        .and_then(|r| r.get::<_, Option<String>>(2));
    if status == "claimed" && action == "refresh" {
        return Ok(json!({"claim_status":"claimed"}));
    }
    if matches!(status, "pending" | "claimed") && action == "claim" {
        return Err("api_promo_already_linked");
    }
    m.call("initialize",json!({"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"vm2api","version":"1.0"}})).await?;
    m.call("notifications/initialized", Value::Null).await?;
    let mut target = body["destination_account_id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    if action == "preview" || op.is_none() {
        if !pro(&vm.vm) {
            return Err("api_promo_pro_required");
        }
        let preview = m.tool("preview_api_credit_promo", json!({})).await?;
        let discovered = m.tool("discover_api_orgs", json!({})).await?;
        let choices: Vec<_> = discovered["destinations"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|r| r["destination_type"] == "api_org")
            .collect();
        m.check()?;
        let state = if preview["ineligibility_reason"] == "already_linked" {
            "claimed"
        } else if preview["eligible"] == true {
            "eligible"
        } else {
            "ineligible"
        };
        let now = CpRoutesState::now_iso();
        let db = cp.vm2_store.db().write().await.map_err(|_| DB)?;
        let changed=db.execute("INSERT INTO openai_api_accounts(account_id,vm_id,claim_status,ineligibility_reason,offer_json,benefit_json,destinations_json,created_at,updated_at,offer_checked_at)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$8,$8) ON CONFLICT(account_id) DO UPDATE SET
          claim_status=CASE WHEN openai_api_accounts.claim_status IN ('pending','claimed') THEN openai_api_accounts.claim_status ELSE EXCLUDED.claim_status END,
          ineligibility_reason=$4,offer_json=$5,benefit_json=COALESCE($6,openai_api_accounts.benefit_json),destinations_json=$7,updated_at=$8,offer_checked_at=$8
          WHERE openai_api_accounts.vm_id=$2",
          &[acc,&id,&state,&preview["ineligibility_reason"].as_str(),&preview.get("offer").map(Value::to_string),&preview.get("benefit").map(Value::to_string),&json!(choices).to_string(),&now]).await.map_err(|_|DB)?;
        if changed != 1 {
            return Err(INVALID);
        }
        if action != "claim" {
            return Ok(
                json!({"claim_status":state,"offer":preview["offer"],"destinations":choices}),
            );
        }
        if state != "eligible" {
            return Err("api_promo_ineligible");
        }
        if target.is_none() && choices.len() == 1 {
            target = choices[0]["destination_account_id"]
                .as_str()
                .map(str::to_owned);
        }
        if !choices
            .iter()
            .any(|d| d["destination_account_id"].as_str() == target.as_deref())
        {
            return Err("api_org_unknown");
        }
    }
    if action == "refresh" {
        target = prior.clone();
    }
    let target = target.ok_or("api_org_required")?;
    if op.is_some() && prior.as_deref() != Some(&target) {
        return Err("api_promo_operation_pending");
    }
    let operation = op.unwrap_or_else(|| Uuid::new_v4().to_string());
    let db = cp.vm2_store.db().write().await.map_err(|_| DB)?;
    let n=db.execute("UPDATE openai_api_accounts SET operation_id=$3,destination_account_id=$4,updated_at=$5 WHERE account_id=$1 AND vm_id=$2
      AND claim_status IN ('eligible','pending') AND (operation_id IS NULL OR (operation_id=$3 AND destination_account_id=$4))",
      &[acc,&id,&operation,&target,&CpRoutesState::now_iso()]).await.map_err(|_|DB)?;
    if n != 1 {
        return Err("api_promo_operation_pending");
    }
    drop(db);
    let linked = m
        .tool(
            "link_api_org",
            json!({"destination_account_id":target,"operation_id":operation}),
        )
        .await?;
    m.check()?;
    if linked["state"] != "active"
        || linked["destination_account_id"]
            .as_str()
            .is_some_and(|s| s != target)
    {
        return Err("api_promo_link_inactive");
    }
    let now = CpRoutesState::now_iso();
    let state = match linked["delivery_result"]["outcome"].as_str() {
        None | Some("pending") => "pending",
        Some(_) => "claimed",
    };
    let mut db = cp.vm2_store.db().write().await.map_err(|_| DB)?;
    let tx = db.transaction().await.map_err(|_| DB)?;
    tx.execute("INSERT INTO openai_api_orgs(organization_id,display_name,created_at,updated_at) VALUES($1,$2,$3,$3) ON CONFLICT(organization_id) DO NOTHING",
        &[&target,&linked["destination_display_name"].as_str().unwrap_or_default(),&now]).await.map_err(|_|DB)?;
    if tx.execute("UPDATE openai_api_accounts SET organization_id=$3,claim_status=$4,delivery_json=$5,link_checked_at=$6,updated_at=$6,last_error=NULL
        WHERE account_id=$1 AND vm_id=$2 AND operation_id=$7 AND claim_status <> 'claimed'",
        &[acc,&id,&target,&state,&linked["delivery_result"].to_string(),&now,&operation]).await.map_err(|_|DB)?!=1{return Err(INVALID)}
    tx.commit().await.map_err(|_| DB)?;
    Ok(json!({"claim_status":state,"organization_id":target}))
}
