use super::*;
use parking_lot::Mutex;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::LazyLock;
use url::Url;
const REDIRECT: &str = "http://127.0.0.1:1455/auth/callback";
const DYNAMIC: &str = "dynamic_agent_client";
struct Attempt {
    public: Value,
    verifier: String,
    nonce: String,
    client: Option<String>,
    subject: String,
    owner: Value,
    email: Option<String>,
    revision: Value,
}
static PENDING: LazyLock<Mutex<HashMap<PathBuf, Attempt>>> = LazyLock::new(Default::default);
fn nonce() -> Result<String> {
    use ring::rand::{SecureRandom, SystemRandom};
    let mut bytes = [0u8; 32];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| storage())?;
    Ok(B64.encode(bytes))
}
fn email(v: &Value) -> Option<String> {
    (v["email_verified"] == true)
        .then(|| v["email"].as_str().map(|s| s.trim().to_ascii_lowercase()))
        .flatten()
        .filter(|s| !s.is_empty())
}
pub fn start(slot: &Slot) -> Result<Value> {
    let _lock = slot.lock()?;
    let owner = slot.owner()?;
    let mut sessions = PENDING.lock();
    sessions.retain(|_, a| a.public["expires_at"].as_i64().unwrap_or_default() > now());
    if let Some(a) = sessions.get(&slot.dir)
        && a.owner == owner
    {
        return Ok(a.public.clone());
    }
    let r = if let Some(r) = slot.record()? {
        r
    } else {
        let r = json!({"host_id":format!("urn:uuid:{}",Uuid::new_v4()),"state":"unbound","enabled":false});
        save(&slot.path(), &r)?;
        r
    };
    let client = r["client_id"]
        .as_str()
        .filter(|s| !s.is_empty() && r["owner"] == owner)
        .map(str::to_owned);
    let subject = r["siwc_subject"]
        .as_str()
        .filter(|_| client.is_some())
        .or_else(|| owner["subject"].as_str())
        .ok_or_else(reauth)?
        .to_owned();
    let state = nonce()?;
    let nonce = nonce()?;
    let verifier = self::nonce()?;
    let mut url = Url::parse(&format!("{ISSUER}/api/accounts/authorize")).map_err(|_| storage())?;
    let challenge = B64.encode(Sha256::digest(verifier.as_bytes()));
    let scope = format!("openid profile email offline_access resource.invoke {PLAN}");
    url.query_pairs_mut().extend_pairs([
        ("client_id", client.as_deref().unwrap_or(DYNAMIC)),
        (
            "ext_agent_host_id",
            r["host_id"].as_str().ok_or_else(storage)?,
        ),
        ("response_type", "code"),
        ("redirect_uri", REDIRECT),
        ("resource", RESOURCE),
        ("scope", &scope),
        ("state", &state),
        ("nonce", &nonce),
        ("code_challenge", &challenge),
        ("code_challenge_method", "S256"),
    ]);
    if client.is_none() {
        url.query_pairs_mut()
            .append_pair("agent_name_hint", "vm2api");
    }
    let public = json!({"session_id":state,"auth_url":url.as_str(),"expires_at":now()+300_000});
    let email = email(&claims(&slot.account()?["id_token"]));
    sessions.insert(
        slot.dir.clone(),
        Attempt {
            public: public.clone(),
            verifier,
            nonce,
            client,
            subject,
            owner,
            email,
            revision: r["revision"].clone(),
        },
    );
    Ok(public)
}
pub fn cancel(slot: &Slot, id: Option<&str>) -> bool {
    let mut sessions = PENDING.lock();
    if sessions
        .get(&slot.dir)
        .is_some_and(|s| id.is_none_or(|id| s.public["session_id"] == id))
    {
        sessions.remove(&slot.dir);
        true
    } else {
        false
    }
}
fn validate(raw: &str, jwks: &Value, client: &str, nonce: &str) -> Option<Value> {
    let (signed, sig) = raw.rsplit_once('.')?;
    let (header, payload) = signed.split_once('.')?;
    let h: Value = serde_json::from_slice(&B64.decode(header).ok()?).ok()?;
    if h["alg"] != "RS256" || !nonempty(&h["kid"]) {
        return None;
    }
    let key = jwks["keys"]
        .as_array()?
        .iter()
        .find(|k| k["kid"] == h["kid"] && k["kty"] == "RSA")?;
    let pk = ring::signature::RsaPublicKeyComponents {
        n: B64.decode(key["n"].as_str()?).ok()?,
        e: B64.decode(key["e"].as_str()?).ok()?,
    };
    pk.verify(
        &ring::signature::RSA_PKCS1_2048_8192_SHA256,
        signed.as_bytes(),
        &B64.decode(sig).ok()?,
    )
    .ok()?;
    let v: Value = serde_json::from_slice(&B64.decode(payload).ok()?).ok()?;
    let aud = v["aud"] == client
        || v["aud"]
            .as_array()
            .is_some_and(|a| a.iter().any(|e| e == client) && (a.len() == 1 || v["azp"] == client));
    if v["iss"] != ISSUER
        || v["nonce"] != nonce
        || !aud
        || !nonempty(&v["sub"])
        || v["exp"].as_i64()? <= now() / 1000
    {
        return None;
    }
    Some(v)
}
pub async fn finish(
    slot: &Slot,
    http: &reqwest::Client,
    session: &str,
    callback: &str,
) -> Result<Value> {
    let bad = || error(400, "siwc_callback_invalid");
    let url = Url::parse(callback).map_err(|_| bad())?;
    if url.fragment().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.as_str().split('?').next() != Some(REDIRECT)
    {
        return Err(bad());
    }
    let mut params = HashMap::new();
    for (k, v) in url.query_pairs() {
        if params.insert(k.into_owned(), v.into_owned()).is_some() {
            return Err(bad());
        }
    }
    if params.get("state").map(String::as_str) != Some(session) || params.contains_key("error") {
        return Err(bad());
    }
    let code = params
        .get("code")
        .filter(|s| !s.is_empty())
        .ok_or_else(bad)?;
    let a = {
        let mut sessions = PENDING.lock();
        if !sessions.get(&slot.dir).is_some_and(|s| {
            s.public["session_id"] == session
                && s.public["expires_at"].as_i64().unwrap_or_default() > now()
        }) {
            return Err(error(409, "siwc_session_expired"));
        }
        sessions.remove(&slot.dir).ok_or_else(bad)?
    };
    let client = params
        .get("client_id")
        .or(a.client.as_ref())
        .filter(|s| !s.is_empty() && *s != DYNAMIC && a.client.as_ref().is_none_or(|c| c == *s))
        .ok_or_else(bad)?;
    if slot.owner()? != a.owner {
        return Err(error(409, "siwc_account_changed"));
    }
    let token: Value = http
        .post(format!("{ISSUER}/api/accounts/oauth/token"))
        .timeout(Duration::from_secs(20))
        .form(&[
            ("grant_type", "authorization_code"),
            ("code", code),
            ("client_id", client),
            ("code_verifier", &a.verifier),
            ("redirect_uri", REDIRECT),
            ("resource", RESOURCE),
        ])
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|_| error(502, "siwc_token_exchange_failed"))?
        .json()
        .await
        .map_err(|_| network())?;
    let mut fields = journal::token_fields(&token, &Value::Null)?;
    let jwks: Value = http
        .get(format!("{ISSUER}/.well-known/jwks.json"))
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|_| network())?
        .json()
        .await
        .map_err(|_| network())?;
    let identity = validate(
        token["id_token"].as_str().ok_or_else(bad)?,
        &jwks,
        client,
        &a.nonce,
    )
    .ok_or_else(|| error(401, "siwc_id_token_invalid"))?;
    let workspace = &identity["https://api.openai.com/auth"]["chatgpt_account_id"];
    if (identity["sub"] != a.subject
        && (a.client.is_some() || a.email.is_none() || email(&identity) != a.email))
        || (nonempty(workspace)
            && nonempty(&a.owner["workspace"])
            && workspace != &a.owner["workspace"])
    {
        return Err(error(409, "siwc_account_mismatch"));
    }
    {
        let _lock = slot.lock()?;
        let old = slot.record()?.ok_or_else(reauth)?;
        if old["revision"] != a.revision
            || slot.owner()? != a.owner
            || PENDING.lock().contains_key(&slot.dir)
        {
            return Err(error(409, "siwc_account_changed"));
        }
        fields["revision"] = json!(Uuid::new_v4().to_string());
        fields["owner"] = a.owner;
        fields["host_id"] = old["host_id"].clone();
        fields["client_id"] = json!(client);
        fields["siwc_subject"] = identity["sub"].clone();
        fields["id_token"] = token["id_token"].clone();
        fields["enabled"] = json!(true);
        save(&slot.path(), &fields)?;
    }
    let _ = slot.refresh_models(http, false).await;
    slot.view()
}
