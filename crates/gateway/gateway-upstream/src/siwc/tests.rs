//! Exercise real HTTP, JWT verification and on-disk recovery over loopback.
use super::*;
use http_body_util::{BodyExt as _, Full};
use hyper::{Request, Response, body::Bytes, server::conn::http1, service::service_fn};
use hyper_util::rt::TokioIo;
use std::sync::OnceLock;
use tokio::sync::{mpsc, oneshot};
use tokio::time::timeout;

fn key() -> &'static ring::rsa::KeyPair {
    static KEY: OnceLock<ring::rsa::KeyPair> = OnceLock::new();
    KEY.get_or_init(|| {
        let der = std::process::Command::new("openssl")
            .args([
                "genpkey",
                "-algorithm",
                "RSA",
                "-outform",
                "DER",
                "-pkeyopt",
                "rsa_keygen_bits:2048",
            ])
            .output()
            .unwrap()
            .stdout;
        ring::rsa::KeyPair::from_der(&der)
            .or_else(|_| ring::rsa::KeyPair::from_pkcs8(&der))
            .unwrap()
    })
}

fn jwks() -> Value {
    let k = ring::rsa::PublicKeyComponents::<Vec<u8>>::from(key().public());
    json!({"keys":[{"kid":"k","kty":"RSA","n":B64.encode(k.n),"e":B64.encode(k.e)}]})
}

fn signed(sub: &str, ws: &str, nonce: Option<&str>) -> String {
    let claims = json!({"iss":ISSUER,"aud":"app_1","sub":sub,"nonce":nonce,"exp":now()/1000+3600,"iat":now()/1000,
        "email":"test@example.invalid","email_verified":true,"https://api.openai.com/auth":{"chatgpt_account_id":ws}});
    let data = format!(
        "{}.{}",
        B64.encode(br#"{"alg":"RS256","kid":"k"}"#),
        B64.encode(claims.to_string())
    );
    let mut sig = vec![0; key().public().modulus_len()];
    key()
        .sign(
            &ring::signature::RSA_PKCS1_SHA256,
            &ring::rand::SystemRandom::new(),
            data.as_bytes(),
            &mut sig,
        )
        .unwrap();
    format!("{data}.{}", B64.encode(sig))
}

fn tokens(id: Option<String>) -> Value {
    let mut v = json!({"access_token":"new-access","refresh_token":"new-refresh","expires_in":3600,"scope":PLAN});
    if let Some(id) = id {
        v["id_token"] = json!(id);
    }
    v
}

type Reply = oneshot::Sender<(u16, Value)>;
struct Mock {
    dir: PathBuf,
    slot: Slot,
    http: reqwest::Client,
    requests: mpsc::UnboundedReceiver<(String, Reply)>,
    server: tokio::task::JoinHandle<()>,
}
impl Drop for Mock {
    fn drop(&mut self) {
        self.server.abort();
        fs::remove_dir_all(&self.dir).unwrap();
    }
}

impl Mock {
    async fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("siwc-{}", Uuid::new_v4()));
        let mut slot = Slot::new(&dir, "slot").unwrap();
        fs::create_dir_all(&slot.dir).unwrap();
        let owner = signed("native", "w", None);
        save(
            &slot.dir.join("codex-credentials.json"),
            &json!({"accounts":[{"id_token":owner}]}),
        )
        .unwrap();
        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        slot.test_issuer = Some(format!("http://{}", listener.local_addr().unwrap()));
        let (tx, requests) = mpsc::unbounded_channel::<(String, Reply)>();
        let server = tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let tx = tx.clone();
                let service = service_fn(move |req: Request<hyper::body::Incoming>| {
                    let tx = tx.clone();
                    async move {
                        let path = req.uri().path().to_owned();
                        req.into_body().collect().await.unwrap();
                        let (reply, rx) = oneshot::channel();
                        tx.send((path, reply)).unwrap();
                        let (status, body) = rx.await.unwrap();
                        Ok::<_, std::convert::Infallible>(
                            Response::builder()
                                .status(status)
                                .body(Full::new(Bytes::from(body.to_string())))
                                .unwrap(),
                        )
                    }
                });
                tokio::spawn(http1::Builder::new().serve_connection(TokioIo::new(stream), service));
            }
        });
        Self {
            dir,
            slot,
            http,
            requests,
            server,
        }
    }

    fn seed(&self) -> Value {
        let r = json!({"owner":self.slot.owner().unwrap(),"enabled":true,"state":"ready","revision":"r",
            "siwc_subject":"bound","client_id":"app_1","id_token":"previous","access_token":"old-access",
            "expires_at":now()+60_000,"refresh_token":"old-refresh","scope":PLAN});
        save(&self.slot.path(), &r).unwrap();
        r
    }

    async fn request(&mut self, expected: &str) -> Reply {
        let (path, reply) = timeout(Duration::from_secs(5), self.requests.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(path, expected);
        reply
    }

    async fn exchange(&mut self) -> Reply {
        self.request("/.well-known/jwks.json")
            .await
            .send((200, jwks()))
            .unwrap();
        self.request("/api/accounts/oauth/token").await
    }

    fn access(&self) -> tokio::task::JoinHandle<Result<Value>> {
        let (slot, http) = (self.slot.clone(), self.http.clone());
        tokio::spawn(async move { slot.access(&http, true).await })
    }

    fn authorize(&self, reg: &Value) -> tokio::task::JoinHandle<Result<()>> {
        let (slot, http) = (self.slot.clone(), self.http.clone());
        let id = reg["session_id"].as_str().unwrap().to_owned();
        let url = format!("http://127.0.0.1:1455/auth/callback?state={id}&code=c&client_id=app_1");
        tokio::spawn(async move { bind::authorize(&slot, &http, &id, &url).await })
    }
}

fn registration(slot: &Slot) -> (Value, Value) {
    let reg = start(slot).unwrap();
    let url = url::Url::parse(reg["auth_url"].as_str().unwrap()).unwrap();
    let nonce = url.query_pairs().find(|(k, _)| k == "nonce").unwrap().1;
    let answer = tokens(Some(signed("bound", "w", Some(&nonce))));
    (reg, answer)
}

#[tokio::test]
async fn callback_survives_jwks_outage_then_commits_once_even_if_disconnected() {
    let mut f = Mock::new().await;
    let (reg, tokens) = registration(&f.slot);
    let first = f.authorize(&reg);
    f.request("/.well-known/jwks.json")
        .await
        .send((503, json!({})))
        .unwrap();
    assert!(first.await.unwrap().is_err());
    let task = f.authorize(&reg);
    let reply = f.exchange().await;
    assert!(f.authorize(&reg).await.unwrap().is_err());
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
    reply.send((200, tokens)).unwrap();
    timeout(Duration::from_secs(5), async {
        while !f.slot.has_binding().unwrap() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    let saved = f.slot.record().unwrap().unwrap();
    assert_eq!(saved["siwc_subject"], "bound");
    assert_eq!(saved["owner"]["subject"], "native");
    assert_eq!(saved["refresh_token"], "new-refresh");
    assert!(f.requests.try_recv().is_err());
}

#[tokio::test]
async fn unbind_invalidates_an_inflight_first_callback() {
    let mut f = Mock::new().await;
    let (reg, tokens) = registration(&f.slot);
    let task = f.authorize(&reg);
    let reply = f.exchange().await;
    f.slot.unbind().unwrap();
    reply.send((200, tokens)).unwrap();
    assert!(task.await.unwrap().is_err());
    assert!(!f.slot.has_binding().unwrap());
}

#[tokio::test]
async fn cancelled_refresh_keeps_the_gate_and_replays_its_receipt_offline() {
    let mut f = Mock::new().await;
    let old = f.seed();
    let first = f.access();
    let reply = f.exchange().await;
    first.abort();
    assert!(first.await.unwrap_err().is_cancelled());
    let second = f.access();
    tokio::task::yield_now().await;
    let id = signed("bound", "w", None);
    reply.send((200, tokens(Some(id.clone())))).unwrap();
    assert_eq!(second.await.unwrap().unwrap()["id_token"], id);
    save(&f.slot.path(), &old).unwrap();
    assert_eq!(
        f.access().await.unwrap().unwrap()["refresh_token"],
        "new-refresh"
    );
    assert_eq!(f.slot.view().unwrap()["renewal_verified"], true);
    assert!(f.requests.try_recv().is_err());
}

#[tokio::test]
async fn preflight_backs_off_and_an_absent_id_token_preserves_the_identity() {
    let mut f = Mock::new().await;
    f.seed();
    let task = f.access();
    f.request("/.well-known/jwks.json")
        .await
        .send((
            200,
            json!({"padding":"x".repeat(1024*1024),"keys":jwks()["keys"]}),
        ))
        .unwrap();
    let mut r = task.await.unwrap().unwrap();
    assert_eq!(r["refresh_token"], "old-refresh");
    assert_eq!(f.slot.view().unwrap()["status"], "refresh_backoff");
    assert_eq!(r["last_refresh_error"]["code"], "jwks_unavailable");
    r["retry_at"] = Value::Null;
    save(&f.slot.path(), &r).unwrap();
    let task = f.access();
    f.exchange().await.send((200, tokens(None))).unwrap();
    let r = task.await.unwrap().unwrap();
    assert_eq!(r["id_token"], "previous");
    assert_eq!(r["siwc_subject"], "bound");
    assert!(r["last_refresh_error"].is_null());
}

#[tokio::test]
async fn rejects_changed_identity_and_reports_only_structured_errors() {
    for (status, answer, code) in [
        (
            200,
            tokens(Some(signed("other", "w", None))),
            "siwc_account_mismatch",
        ),
        (
            200,
            tokens(Some(signed("bound", "wrong", None))),
            "siwc_account_mismatch",
        ),
        (200, tokens(Some("invalid".into())), "siwc_id_token_invalid"),
        (200, json!({"scope":"openid"}), "siwc_plan_scope_missing"),
        (
            400,
            json!({"error":"invalid_client","error_description":"secret"}),
            "invalid_client",
        ),
        (
            401,
            json!({"error":{"code":"invalid_grant","detail":"secret"}}),
            "invalid_grant",
        ),
        (
            400,
            json!({"error":"refresh_token_reused"}),
            "refresh_token_reused",
        ),
    ] {
        let mut f = Mock::new().await;
        f.seed();
        let task = f.access();
        f.exchange().await.send((status, answer)).unwrap();
        assert!(task.await.unwrap().is_err());
        let view = f.slot.view().unwrap();
        assert_eq!(view["status"], "reauth_required");
        let err = &view["last_refresh_error"];
        assert_eq!(err["code"], code);
        assert_eq!(err["http_status"], status);
        assert!(err["duration_ms"].is_number());
        let r = f.slot.record().unwrap().unwrap();
        assert!(r["refresh_token"].is_null());
        assert_eq!(r["client_id"].is_null(), code == "invalid_client");
        assert!(!r.to_string().contains("secret"));
    }
}

#[tokio::test]
async fn unknown_outcomes_never_replay_or_echo_the_upstream_body() {
    for (status, answer) in [
        (503, json!({"error":"invalid_grant"})),
        (400, json!({"error":"secret"})),
        (200, json!({"padding":"secret".repeat(180_000)})),
    ] {
        let mut f = Mock::new().await;
        f.seed();
        let task = f.access();
        f.exchange().await.send((status, answer)).unwrap();
        assert_eq!(task.await.unwrap().unwrap()["access_token"], "old-access");
        assert_eq!(
            f.access().await.unwrap().unwrap()["state"],
            "refresh_outcome_unknown"
        );
        assert!(f.requests.try_recv().is_err());
        let view = f.slot.view().unwrap();
        assert_eq!(view["last_refresh_error"]["outcome_unknown"], true);
        assert!(!view.to_string().contains("secret"));
    }
    let old =
        json!({"stage":"secret","code":"secret","duration_ms":"secret","http_status":"secret"});
    assert!(
        !journal::public_error(&old)
            .unwrap()
            .to_string()
            .contains("secret")
    );
}
