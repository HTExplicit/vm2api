use super::auth::{BOOTSTRAP_CLIENT, valid_client_id};
use super::*;
use parking_lot::Mutex;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::LazyLock;
use subtle::ConstantTimeEq as _;
use url::Url;

const REDIRECT: &str = "http://127.0.0.1:1455/auth/callback";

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
        let r = Slot::unbound(&json!(Uuid::new_v4().urn().to_string()));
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
        ("client_id", client.as_deref().unwrap_or(BOOTSTRAP_CLIENT)),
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
fn pending<'a>(
    sessions: &'a HashMap<PathBuf, Attempt>,
    path: &Path,
    session: &str,
) -> Result<&'a Attempt> {
    sessions
        .get(path)
        .filter(|a| {
            a.public["session_id"] == session
                && a.public["expires_at"].as_i64().unwrap_or_default() > now()
        })
        .ok_or_else(|| error(409, "siwc_session_expired"))
}

pub async fn finish(
    slot: &Slot,
    http: &reqwest::Client,
    session: &str,
    callback: &str,
) -> Result<Value> {
    authorize(slot, http, session, callback).await?;
    let _ = slot.refresh_models(http, false).await;
    slot.view()
}

pub(super) async fn authorize(
    slot: &Slot,
    http: &reqwest::Client,
    session: &str,
    callback: &str,
) -> Result<()> {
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
    if !params
        .get("state")
        .is_some_and(|s| bool::from(s.as_bytes().ct_eq(session.as_bytes())))
        || params.contains_key("error")
    {
        return Err(bad());
    }
    let code = params
        .remove("code")
        .filter(|s| !s.is_empty())
        .ok_or_else(bad)?;
    let client = {
        let owner = slot.owner()?;
        let sessions = PENDING.lock();
        let a = pending(&sessions, &slot.dir, session)?;
        if owner != a.owner {
            return Err(error(409, "siwc_account_changed"));
        }
        match (&a.client, params.remove("client_id")) {
            (Some(saved), Some(issued)) if saved != &issued => return Err(bad()),
            (Some(saved), _) => saved.clone(),
            (None, Some(issued)) if valid_client_id(&issued) => issued,
            _ => return Err(bad()),
        }
    };
    // A failed key fetch leaves the single-use authorization code and session intact.
    let keys = slot.keys(http).await?;
    let a = {
        let _lock = slot.lock()?;
        let owner = slot.owner()?;
        let r = slot.record()?.ok_or_else(reauth)?;
        let mut sessions = PENDING.lock();
        let a = pending(&sessions, &slot.dir, session)?;
        if owner != a.owner || r["revision"] != a.revision {
            return Err(error(409, "siwc_account_changed"));
        }
        sessions.remove(&slot.dir).ok_or_else(bad)?
    };
    let (slot, http) = (slot.clone(), http.clone());
    tokio::spawn(async move {
        let (ok, body) = auth::send(
            http.post(format!("{}/api/accounts/oauth/token", slot.issuer()))
                .timeout(Duration::from_secs(20))
                .form(&[
                    ("grant_type", "authorization_code"),
                    ("code", &code),
                    ("client_id", &client),
                    ("code_verifier", &a.verifier),
                    ("redirect_uri", REDIRECT),
                    ("resource", RESOURCE),
                ]),
        )
        .await
        .map_err(|_| error(502, "siwc_token_exchange_failed"))?;
        if !ok {
            return Err(error(502, "siwc_token_exchange_failed"));
        }
        let token: Value = serde_json::from_slice(&body).map_err(|_| network())?;
        let mut fields = journal::token_fields(&token, &Value::Null)?;
        let identity = keys
            .verify(
                token["id_token"].as_str().ok_or_else(bad)?,
                &client,
                Some(&a.nonce),
                now() / 1000,
            )
            .map_err(|_| error(401, "siwc_id_token_invalid"))?;
        // A first registration can use a different subject for the same verified email.
        let same_email = a.client.is_none()
            && identity.email_verified == Some(true)
            && a.email.as_ref().is_some_and(|known| {
                identity
                    .email
                    .as_ref()
                    .is_some_and(|s| s.trim().eq_ignore_ascii_case(known))
            });
        if (identity.sub != a.subject && !same_email) || !identity.matches_workspace(&a.owner) {
            return Err(error(409, "siwc_account_mismatch"));
        }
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
        fields["siwc_subject"] = json!(identity.sub);
        fields["id_token"] = token["id_token"].clone();
        fields["enabled"] = json!(true);
        save(&slot.path(), &fields)
    })
    .await
    .map_err(|_| storage())?
}
