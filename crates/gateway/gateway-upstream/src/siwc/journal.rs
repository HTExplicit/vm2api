//! Compatible with the v1 grant journal. Claim before POST and save a sealed
//! result before replacing the slot file. A lost reply is never retried.
use super::*;
use aes_gcm::{
    Aes256Gcm, KeyInit, Nonce,
    aead::{Aead, AeadCore, OsRng},
};
use hkdf::Hkdf;
use sha2::{Digest, Sha256};
use std::os::unix::fs::DirBuilderExt;

fn fingerprint(r: &Value) -> String {
    hex::encode(Sha256::digest(
        json!([r["client_id"], r["refresh_token"]]).to_string(),
    ))
}
fn cipher(r: &Value) -> Result<Aes256Gcm> {
    let mut key = [0u8; 32];
    Hkdf::<Sha256>::new(
        Some(r["client_id"].as_str().ok_or_else(reauth)?.as_bytes()),
        r["refresh_token"].as_str().ok_or_else(reauth)?.as_bytes(),
    )
    .expand(b"vm2api/siwc-receipt/v1", &mut key)
    .map_err(|_| storage())?;
    Aes256Gcm::new_from_slice(&key).map_err(|_| storage())
}
fn receipt(r: &Value, id: &str, fields: &Value) -> Result<Value> {
    let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
    let plain =
        json!({"owner":r["owner"],"vmId":id,"revision":r["revision"],"fields":fields}).to_string();
    let encrypted = cipher(r)?
        .encrypt(&nonce, plain.as_bytes())
        .map_err(|_| storage())?;
    Ok(
        json!({"version":1,"at":now(),"state":"complete","data":B64.encode([nonce.as_slice(),&encrypted].concat())}),
    )
}
fn recover(r: &Value, id: &str, data: &Value) -> Result<Value> {
    let bytes = B64
        .decode(data.as_str().ok_or_else(storage)?)
        .map_err(|_| storage())?;
    if bytes.len() < 28 {
        return Err(storage());
    }
    let plain = cipher(r)?
        .decrypt(Nonce::from_slice(&bytes[..12]), &bytes[12..])
        .map_err(|_| storage())?;
    let v: Value = serde_json::from_slice(&plain).map_err(|_| storage())?;
    if r["owner"] != v["owner"]
        || (v["vmId"] == id && r["revision"] != v["revision"])
        || !v["fields"].is_object()
    {
        return Err(storage());
    }
    Ok(v["fields"].clone())
}
pub(super) fn token_fields(v: &Value, r: &Value) -> Result<Value> {
    let scope = v
        .get("scope")
        .unwrap_or(&r["scope"])
        .as_str()
        .unwrap_or_default();
    if !scope.split_whitespace().any(|s| s == PLAN) {
        return Err(error(401, "siwc_plan_scope_missing"));
    }
    let ttl = v["expires_in"]
        .as_i64()
        .or_else(|| v["expires_in"].as_str()?.parse().ok())
        .unwrap_or_default();
    if !(1..=8_000_000_000_000).contains(&ttl)
        || !nonempty(&v["access_token"])
        || !nonempty(&v["refresh_token"])
    {
        return Err(error(502, "siwc_grant_incomplete"));
    }
    let t = &v["earliest_refresh_at"];
    let earliest = t
        .as_f64()
        .or_else(|| t.as_str()?.parse().ok())
        .filter(|n| n.is_finite() && *n > 0.0 && *n <= 8.64e12)
        .map(|s| (s * 1000.0) as i64)
        .or_else(|| {
            chrono::DateTime::parse_from_rfc3339(t.as_str()?)
                .ok()
                .map(|d| d.timestamp_millis())
        });
    Ok(
        json!({"access_token":v["access_token"],"refresh_token":v["refresh_token"],"expires_at":now()+ttl*1000,
        "earliest_refresh_at":earliest,"scope":scope,"state":"ready","access_rejected":false,
        "retry_at":null,"refresh_failures":0,"last_refresh_error":null}),
    )
}
fn unknown() -> Value {
    json!({"state":"refresh_outcome_unknown","retry_at":null,"last_refresh_error":{"at":now(),"stage":"token_exchange","outcome_unknown":true}})
}
async fn exchange(r: &Value, client: &reqwest::Client) -> Value {
    let res = client
        .post(format!("{ISSUER}/api/accounts/oauth/token"))
        .timeout(Duration::from_secs(20))
        .form(&[
            ("grant_type", "refresh_token"),
            ("client_id", r["client_id"].as_str().unwrap_or_default()),
            (
                "refresh_token",
                r["refresh_token"].as_str().unwrap_or_default(),
            ),
            ("resource", RESOURCE),
        ])
        .send()
        .await;
    let res = match res {
        Ok(v) => v,
        Err(e) if e.is_connect() => {
            let failures = r["refresh_failures"]
                .as_u64()
                .unwrap_or_default()
                .saturating_add(1)
                .min(5);
            return json!({"state":"ready","retry_at":now()+(30_000i64<<(failures-1)).min(300_000),"refresh_failures":failures});
        }
        Err(_) => return unknown(),
    };
    let status = res.status().as_u16();
    let Ok(payload) = res.json::<Value>().await else {
        return unknown();
    };
    let proof = payload["error"]
        .as_str()
        .or_else(|| payload["error"]["code"].as_str());
    let rejected = matches!(status, 400 | 401)
        && matches!(
            proof,
            Some(
                "invalid_grant"
                    | "invalid_refresh_token"
                    | "token_expired"
                    | "refresh_token_expired"
                    | "refresh_token_invalidated"
                    | "refresh_token_reused"
                    | "invalid_client"
            )
        );
    if !rejected && !(200..300).contains(&status) {
        return unknown();
    }
    if !rejected {
        match token_fields(&payload, r) {
            Ok(mut patch) => {
                patch["last_refresh_success_at"] = json!(now());
                return patch;
            }
            Err(GatewayError::Blocked { code, .. }) if code == "siwc_plan_scope_missing" => {}
            _ => return unknown(),
        }
    }
    let mut patch = json!({"state":"reauth_required","access_token":null,"refresh_token":null,"id_token":null,"retry_at":null,
        "refresh_failures":0,"last_refresh_error":{"at":now(),"stage":"token_response","outcome_unknown":false}});
    if proof == Some("invalid_client") {
        patch["client_id"] = Value::Null;
    }
    patch
}
pub(super) async fn renew(slot: &Slot, old: &Value, client: &reqwest::Client) -> Result<Value> {
    let parent = slot.dir.parent().ok_or_else(storage)?;
    let dir = parent.join(".siwc-renewals");
    if !dir.exists() {
        if let Err(e) = fs::DirBuilder::new().mode(0o700).create(&dir)
            && e.kind() != std::io::ErrorKind::AlreadyExists
        {
            return Err(storage());
        }
        fs::File::open(parent)
            .and_then(|d| d.sync_all())
            .map_err(|_| storage())?;
    }
    if dir.is_symlink() || !dir.is_dir() {
        return Err(storage());
    }
    let mut current = old.clone();
    let mut seen = std::collections::HashSet::new();
    loop {
        let hash = fingerprint(&current);
        if !seen.insert(hash.clone()) || seen.len() > 1024 {
            return Err(storage());
        }
        let path = dir.join(format!("{hash}.json"));
        let claim = {
            let lock = fs::File::open(&dir).map_err(|_| storage())?;
            lock.try_lock().map_err(|_| error(409, "siwc_busy"))?;
            let entry = read(&path)?;
            if entry
                .as_ref()
                .is_some_and(|e| e["version"] != 1 || !e["at"].is_number())
            {
                return Err(storage());
            }
            match entry.as_ref().and_then(|e| e["state"].as_str()) {
                Some("complete") => {
                    let patch = recover(&current, &slot.id, &entry.ok_or_else(storage)?["data"])?;
                    current = slot.update(&current, &patch)?;
                    if !can_renew(&current) || fingerprint(&current) == hash {
                        return Ok(current);
                    }
                    continue;
                }
                Some("pending") => return slot.update(&current, &unknown()),
                Some("deferred") => {
                    let retry = entry.ok_or_else(storage)?["retry_at"]
                        .as_i64()
                        .ok_or_else(storage)?;
                    if retry > now() {
                        return slot.update(&current, &json!({"retry_at":retry}));
                    }
                }
                None if entry.is_none() => {}
                _ => return Err(storage()),
            }
            if seen.len() > 1 || !can_renew(&current) || refresh_at(&current) > now() {
                return Ok(current);
            }
            let _slot = slot.lock()?;
            if slot.record()?.as_ref() != Some(&current) {
                return Err(error(409, "siwc_account_changed"));
            }
            slot.ensure_owner(&current)?;
            let marker = json!({"version":1,"at":now(),"state":"pending"});
            save(&path, &marker)?;
            marker
        };
        let patch = exchange(&current, client).await;
        let result = if patch["retry_at"].is_number() {
            json!({"version":1,"state":"deferred","at":now(),"retry_at":patch["retry_at"]})
        } else {
            receipt(&current, &slot.id, &patch)?
        };
        if read(&path)?.as_ref() != Some(&claim) {
            return Err(storage());
        }
        save(&path, &result)?;
        return slot.update(&current, &patch);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn receipt_is_bound_to_owner_and_revision() {
        let mut r = json!({"owner":{"subject":"a","workspace":"w"},"revision":"1","client_id":"test","refresh_token":"fixture"});
        let patch = unknown();
        let data = receipt(&r, "slot", &patch).unwrap();
        assert_eq!(recover(&r, "slot", &data["data"]).unwrap(), patch);
        r["revision"] = json!("2");
        assert!(recover(&r, "slot", &data["data"]).is_err());
        r["owner"]["subject"] = json!("b");
        assert!(recover(&r, "other", &data["data"]).is_err());
    }
    #[test]
    fn unknown_outcome_can_finish_using_an_unexpired_grant_but_never_replay() {
        let r = json!({"access_token":"fake","expires_at":now()+60_000,"client_id":"id","refresh_token":"unused","state":"refresh_outcome_unknown"});
        assert!(valid(&r));
        assert!(!can_renew(&r));
    }
}
