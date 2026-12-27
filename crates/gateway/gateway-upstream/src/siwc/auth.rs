//! Shared SIWC verification and OAuth response handling. Adapted from
//! codex-proxy-rs under Apache-2.0, see THIRD_PARTY_NOTICES.txt.
use super::ISSUER;
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::Deserialize;
use serde_json::Value;
use subtle::ConstantTimeEq as _;

/// Client id of the first sign-in; the callback returns the one issued to this installation.
pub const BOOTSTRAP_CLIENT: &str = "dynamic_agent_client";
const MAX_RESPONSE_BYTES: usize = 1024 * 1024;
const CLOCK_LEEWAY_SEC: i64 = 5;

/// Why a token request did not produce a grant.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Failure {
    /// Network, 5xx or an answer that says nothing about the grant.
    Unavailable,
    /// OpenAI refused the grant, or its identity does not verify.
    Rejected,
    /// Signed in, but the use of ChatGPT tokens was not granted.
    SharingDisabled,
}

impl Failure {
    /// Only a structured OAuth error code ends a grant; never a status or free text.
    pub fn from_token_response(body: &[u8]) -> Self {
        let Ok(value) = serde_json::from_slice::<Value>(body) else {
            return Self::Unavailable;
        };
        match oauth_error(&value) {
            Some("access_denied" | "invalid_scope") => Self::Rejected,
            Some(code) if grant_rejected(code) => Self::Rejected,
            _ => Self::Unavailable,
        }
    }
}

pub(super) fn oauth_error(value: &Value) -> Option<&str> {
    value
        .get("error")
        .and_then(|e| e.as_str().or_else(|| e.get("code")?.as_str()))
        .or_else(|| value.get("code")?.as_str())
}

pub(super) fn grant_rejected(code: &str) -> bool {
    matches!(
        code,
        "invalid_grant"
            | "invalid_refresh_token"
            | "token_expired"
            | "refresh_token_expired"
            | "refresh_token_invalidated"
            | "refresh_token_reused"
            | "invalid_client"
    )
}

pub fn valid_client_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 200
        && id != BOOTSTRAP_CLIENT
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

#[derive(Deserialize)]
pub struct Keys {
    keys: Vec<Key>,
}

#[derive(Deserialize)]
struct Key {
    kid: Option<String>,
    kty: String,
    alg: Option<String>,
    #[serde(rename = "use")]
    usage: Option<String>,
    key_ops: Option<Vec<String>>,
    n: Option<String>,
    e: Option<String>,
}

#[derive(Deserialize)]
struct Header {
    alg: String,
    kid: Option<String>,
    crit: Option<Value>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Audience {
    Single(String),
    Multiple(Vec<String>),
}

#[derive(Deserialize)]
pub struct Identity {
    pub iss: String,
    pub sub: String,
    aud: Audience,
    azp: Option<String>,
    nonce: Option<String>,
    pub email: Option<String>,
    pub(super) email_verified: Option<bool>,
    #[serde(rename = "https://api.openai.com/auth")]
    auth: Option<Value>,
    exp: i64,
    iat: i64,
    nbf: Option<i64>,
}

impl Identity {
    pub(super) fn matches_workspace(&self, owner: &Value) -> bool {
        let ws = self
            .auth
            .as_ref()
            .and_then(|v| v["chatgpt_account_id"].as_str());
        ws.is_none_or(|id| {
            id.trim().is_empty()
                || !super::nonempty(&owner["workspace"])
                || owner["workspace"] == id
        })
    }
}

impl Keys {
    pub async fn fetch(request: reqwest::RequestBuilder) -> Result<Self, Failure> {
        let (ok, body) = send(request).await?;
        if !ok {
            return Err(Failure::Unavailable);
        }
        let mut keys: Self = serde_json::from_slice(&body).map_err(|_| Failure::Unavailable)?;
        keys.keys.retain(|k| {
            k.kty == "RSA"
                && k.alg.as_deref().is_none_or(|a| a == "RS256")
                && k.usage.as_deref().is_none_or(|u| u == "sig")
                && k.key_ops
                    .as_ref()
                    .is_none_or(|ops| ops.iter().any(|op| op == "verify"))
        });
        keys.keys
            .iter()
            .any(|k| {
                k.kid.as_ref().is_some_and(|id| !id.is_empty()) && k.n.is_some() && k.e.is_some()
            })
            .then_some(keys)
            .ok_or(Failure::Unavailable)
    }

    /// Verify an ID token issued to `client_id`; `nonce` is known only at sign-in.
    pub fn verify(
        &self,
        token: &str,
        client_id: &str,
        nonce: Option<&str>,
        now_sec: i64,
    ) -> Result<Identity, Failure> {
        let decode = |part: &str| URL_SAFE_NO_PAD.decode(part).map_err(|_| Failure::Rejected);
        let (signed, signature) = token.rsplit_once('.').ok_or(Failure::Rejected)?;
        let (header, claims) = signed.split_once('.').ok_or(Failure::Rejected)?;
        let header: Header =
            serde_json::from_slice(&decode(header)?).map_err(|_| Failure::Rejected)?;
        if header.alg != "RS256" || header.crit.is_some() {
            return Err(Failure::Rejected);
        }
        let kid = header
            .kid
            .filter(|k| !k.is_empty())
            .ok_or(Failure::Rejected)?;
        let mut matching = self.keys.iter().filter(|k| k.kid.as_ref() == Some(&kid));
        let (Some(key), None) = (matching.next(), matching.next()) else {
            return Err(Failure::Rejected);
        };
        let component = |v: &Option<String>| -> Result<Vec<u8>, Failure> {
            let bytes = decode(v.as_deref().ok_or(Failure::Rejected)?)?;
            Ok(bytes.into_iter().skip_while(|b| *b == 0).collect())
        };
        ring::signature::RsaPublicKeyComponents {
            n: component(&key.n)?,
            e: component(&key.e)?,
        }
        .verify(
            &ring::signature::RSA_PKCS1_2048_8192_SHA256,
            signed.as_bytes(),
            &decode(signature)?,
        )
        .map_err(|_| Failure::Rejected)?;

        let id: Identity =
            serde_json::from_slice(&decode(claims)?).map_err(|_| Failure::Rejected)?;
        let audience = match &id.aud {
            Audience::Single(aud) => aud == client_id,
            Audience::Multiple(auds) => {
                auds.iter().any(|aud| aud == client_id) && (auds.len() == 1 || id.azp.is_some())
            }
        };
        let nonce_ok = nonce.is_none_or(|expected| {
            id.nonce
                .as_deref()
                .is_some_and(|actual| bool::from(actual.as_bytes().ct_eq(expected.as_bytes())))
        });
        let valid = id.iss == ISSUER
            && audience
            && id.azp.as_deref().is_none_or(|azp| azp == client_id)
            && !id.sub.trim().is_empty()
            && !id.sub.chars().any(char::is_control)
            && id.exp > now_sec - CLOCK_LEEWAY_SEC
            && id.iat <= now_sec + CLOCK_LEEWAY_SEC
            && id.nbf.is_none_or(|nbf| nbf <= now_sec + CLOCK_LEEWAY_SEC)
            && nonce_ok;
        valid.then_some(id).ok_or(Failure::Rejected)
    }
}

/// `(2xx, body)`; transport errors carry no detail, they can quote the proxy URL.
pub async fn send(request: reqwest::RequestBuilder) -> Result<(bool, Vec<u8>), Failure> {
    let response = request.send().await.map_err(|_| Failure::Unavailable)?;
    let ok = response.status().is_success();
    Ok((ok, read_body(response).await?))
}

pub(super) async fn read_body(mut response: reqwest::Response) -> Result<Vec<u8>, Failure> {
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| Failure::Unavailable)? {
        if body.len() + chunk.len() > MAX_RESPONSE_BYTES {
            return Err(Failure::Unavailable);
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}
