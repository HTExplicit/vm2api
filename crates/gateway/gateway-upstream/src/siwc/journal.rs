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
use std::time::Instant;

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
    json!({"state":"refresh_outcome_unknown","retry_at":null,"last_refresh_error":{"at":now(),"stage":"interrupted","outcome_unknown":true}})
}

fn retry(r: &Value) -> Value {
    let failures = r["refresh_failures"]
        .as_u64()
        .unwrap_or_default()
        .saturating_add(1)
        .min(5);
    json!({"state":"ready","retry_at":now()+(30_000i64<<(failures-1)).min(300_000),"refresh_failures":failures})
}

fn rejected(code: &str) -> Value {
    let mut patch = json!({"state":"reauth_required","access_token":null,"refresh_token":null,"id_token":null,
        "retry_at":null,"refresh_failures":0});
    if code == "invalid_client" {
        patch["client_id"] = Value::Null;
    }
    patch
}

fn failure(
    mut patch: Value,
    start: Instant,
    stage: &str,
    code: &str,
    status: Option<u16>,
) -> Value {
    patch["last_refresh_error"] = json!({"at":now(),"stage":stage,"code":code,
        "http_status":status,"duration_ms":start.elapsed().as_millis(),
        "outcome_unknown":patch["state"]=="refresh_outcome_unknown"});
    patch
}

pub(super) fn public_error(f: &Value) -> Option<Value> {
    if !f.is_object() {
        return None;
    }
    let stage = f["stage"].as_str().filter(|s| {
        matches!(
            *s,
            "proxy_selection"
                | "proxy_connect"
                | "connect"
                | "tls_handshake"
                | "persistence"
                | "token_exchange"
                | "token_response"
                | "interrupted"
        )
    });
    let code = f["code"].as_str().filter(|s| {
        matches!(
            *s,
            "jwks_unavailable"
                | "connect_failed"
                | "request_failed"
                | "request_timeout"
                | "invalid_response"
                | "http_error"
                | "siwc_plan_scope_missing"
                | "siwc_grant_incomplete"
                | "siwc_id_token_invalid"
                | "siwc_account_mismatch"
        ) || auth::grant_rejected(s)
    });
    Some(
        json!({"at":f["at"].as_i64(),"stage":stage,"code":code,"http_status":f["http_status"].as_u64(),
        "duration_ms":f["duration_ms"].as_u64(),"outcome_unknown":f["outcome_unknown"].as_bool()}),
    )
}

fn refreshed_identity(
    r: &Value,
    id: &Value,
    keys: &auth::Keys,
) -> std::result::Result<String, &'static str> {
    let invalid = "siwc_id_token_invalid";
    let identity = keys
        .verify(
            id.as_str().ok_or(invalid)?,
            r["client_id"].as_str().ok_or(invalid)?,
            None,
            now() / 1000,
        )
        .map_err(|_| invalid)?;
    // Older bindings can predate the separate SIWC subject field.
    let previous = claims(&r["id_token"]);
    let subject = r["siwc_subject"]
        .as_str()
        .or_else(|| previous["sub"].as_str())
        .or_else(|| r["owner"]["subject"].as_str());
    if subject != Some(&identity.sub) || !identity.matches_workspace(&r["owner"]) {
        return Err("siwc_account_mismatch");
    }
    Ok(identity.sub)
}

async fn exchange(url: &str, r: &Value, client: &reqwest::Client, keys: &auth::Keys) -> Value {
    let start = Instant::now();
    let res = client
        .post(url)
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
            return failure(retry(r), start, "connect", "connect_failed", None);
        }
        Err(e) => {
            return failure(
                unknown(),
                start,
                "token_exchange",
                if e.is_timeout() {
                    "request_timeout"
                } else {
                    "request_failed"
                },
                None,
            );
        }
    };
    let status = res.status().as_u16();
    let fail = |patch, code: &str| failure(patch, start, "token_response", code, Some(status));
    let Ok(payload) = auth::read_body(res).await.and_then(|body| {
        serde_json::from_slice::<Value>(&body).map_err(|_| auth::Failure::Unavailable)
    }) else {
        return fail(unknown(), "invalid_response");
    };
    if !(200..300).contains(&status) {
        if matches!(status, 400 | 401)
            && let Some(code) = auth::oauth_error(&payload)
            && auth::grant_rejected(code)
        {
            return fail(rejected(code), code);
        }
        return fail(unknown(), "http_error");
    }
    let mut patch = match token_fields(&payload, r) {
        Ok(fields) => fields,
        Err(GatewayError::Blocked { code, .. }) if code == "siwc_plan_scope_missing" => {
            return fail(rejected(&code), &code);
        }
        _ => return fail(unknown(), "siwc_grant_incomplete"),
    };
    if !payload["id_token"].is_null() {
        match refreshed_identity(r, &payload["id_token"], keys) {
            Ok(subject) => {
                patch["siwc_subject"] = json!(subject);
                patch["id_token"] = payload["id_token"].clone();
            }
            Err(code) => return fail(rejected(code), code),
        }
    }
    patch["last_refresh_success_at"] = json!(now());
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
                let retry = entry.as_ref().ok_or_else(storage)?["retry_at"]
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
        // Completed receipts never require network access. Fetch keys before claiming
        // a new exchange so an unavailable JWKS cannot strand a rotating token.
        let start = Instant::now();
        let Ok(keys) = slot.keys(client).await else {
            return slot.update(
                &current,
                &failure(retry(&current), start, "connect", "jwks_unavailable", None),
            );
        };
        let claim = {
            let lock = fs::File::open(&dir).map_err(|_| storage())?;
            lock.try_lock().map_err(|_| error(409, "siwc_busy"))?;
            if read(&path)? != entry {
                return Err(error(409, "siwc_busy"));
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
        let patch = exchange(
            &format!("{}/api/accounts/oauth/token", slot.issuer()),
            &current,
            client,
            &keys,
        )
        .await;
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
