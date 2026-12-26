use super::fixtures::{member, node_cfg, release_err, release_ok, req};
use compact_str::CompactString;
use scheduler_core::node_state::TransientBanHold;
use scheduler_core::{EngineOptions, ManualClock, SchedulerEngine};
use scheduler_proto::*;
use std::sync::Arc;

const FIRST: &str = "codex_vm:a";

#[test]
fn codex_overload_requires_explicit_evidence_and_respects_quota_and_auth() {
    use scheduler_core::health::is_request_scoped_failure;
    let mut report = FailureReport {
        http_status: 503,
        error_class: ErrorClass::Server5xx,
        error_message: Some("server_is_overloaded".to_owned()),
        ..Default::default()
    };
    assert!(!is_request_scoped_failure(NodeType::CodexVm, &report));
    report.error_signature = Some("server_is_overloaded".to_owned());
    assert!(is_request_scoped_failure(NodeType::CodexVm, &report));
    for node in [
        NodeType::ClaudeVm,
        NodeType::GeminiEnv,
        NodeType::ApiEndpoint,
    ] {
        assert!(!is_request_scoped_failure(node, &report));
    }
    report.http_status = 429;
    report.error_class = ErrorClass::RateLimit429;
    assert!(is_request_scoped_failure(NodeType::CodexVm, &report));
    report.quota_exhausted_confirmed = Some(true);
    assert!(!is_request_scoped_failure(NodeType::CodexVm, &report));
    report.quota_exhausted_confirmed = None;
    report.error_class = ErrorClass::AuthError;
    report.http_status = 401;
    assert!(!is_request_scoped_failure(NodeType::CodexVm, &report));
}

fn setup(ids: &[&str], mode: CredentialHealthMode) -> (SchedulerEngine, Arc<ManualClock>) {
    let clock = Arc::new(ManualClock::new(1_800_000_000_000));
    let eng = SchedulerEngine::with_clock(EngineOptions::default(), clock.clone());
    let mut pool = PoolConfig {
        id: "gpt".into(),
        ..Default::default()
    };
    let mut nodes = Vec::new();
    for (i, id) in ids.iter().enumerate() {
        let key = format!("codex_vm:{id}");
        let mut m = member(&key, id, MemberRole::Active, i as i32);
        m.node_type = NodeType::CodexVm;
        pool.members.push(m);
        let mut node = node_cfg(&key, id, 8, 10, 4, 100);
        node.node_type = NodeType::CodexVm;
        node.provider = Provider::Openai;
        nodes.push(node);
    }
    eng.bootstrap(BootstrapRequest {
        controller_epoch: "ep1".into(),
        role: Role::Leader,
        config_version: Some(1),
        config_snapshot: ConfigSnapshot {
            config_version: 1,
            pools: vec![pool],
            nodes,
            credential_health: CredentialHealthPolicy {
                codex: mode,
                ..Default::default()
            },
            ..Default::default()
        },
        ..Default::default()
    });
    (eng, clock)
}

fn request(id: &str) -> AcquireRequest {
    let mut r = req(id, "gpt", "gpt-5.4", id);
    r.protocol = "openai.responses".into();
    r.model_family = ModelFamily::Openai;
    r.no_queue = true;
    r
}

fn overload(eng: &SchedulerEngine, id: CompactString, code: Option<&str>, status: u16) {
    eng.release(ReleaseRequest {
        lease_id: id,
        outcome: ReleaseOutcome::Error,
        http_status: Some(status),
        error_class: Some(if code.is_some() {
            ErrorClass::Server5xx
        } else {
            ErrorClass::Overloaded529
        }),
        error_signature: code.map(str::to_owned),
        retry_after_sec: Some(3600),
        ..Default::default()
    });
}

#[tokio::test]
async fn siwc_handshake_never_penalizes_the_account() {
    use scheduler_core::health::is_request_scoped_failure;

    let report = FailureReport {
        http_status: 502,
        error_class: ErrorClass::Transport,
        error_signature: Some("siwc_ws_handshake_not_sent".into()),
        ..Default::default()
    };
    assert!(is_request_scoped_failure(NodeType::CodexVm, &report));
    assert!(!is_request_scoped_failure(NodeType::ClaudeVm, &report));
    for (status, class) in [
        (401, ErrorClass::AuthError),
        (429, ErrorClass::RateLimit429),
        (502, ErrorClass::Server5xx),
        (504, ErrorClass::Transport),
    ] {
        let other = FailureReport {
            http_status: status,
            error_class: class,
            ..report.clone()
        };
        assert!(!is_request_scoped_failure(NodeType::CodexVm, &other));
    }
    for mode in [
        CredentialHealthMode::Off,
        CredentialHealthMode::Shadow,
        CredentialHealthMode::Enforce,
    ] {
        let (eng, _) = setup(&["a"], mode);
        for i in 0..20 {
            let lease = eng.acquire(request(&format!("dial-{i}"))).await.unwrap();
            eng.release(ReleaseRequest {
                lease_id: lease.lease_id,
                outcome: ReleaseOutcome::Error,
                http_status: Some(report.http_status),
                error_class: Some(report.error_class),
                error_signature: report.error_signature.clone(),
                ..Default::default()
            });
            assert_eq!(eng.node_health_snapshot(FIRST), (0, 0, false, 0));
            assert!(eng.node_quality(FIRST).is_none());
            assert_eq!(eng.transient_ban_snapshot(FIRST), (0, None, None));
            assert_eq!(eng.model_cooldown_until_ms(FIRST, "gpt-5.4"), 0);
        }
        let next = eng.acquire(request("ordinary-transport")).await.unwrap();
        release_err(&eng, &next.lease_id, ErrorClass::Transport, 502, None);
        assert!(eng.node_health_snapshot(FIRST).0 > 0);
    }

    let (eng, _) = setup(&["a", "b"], CredentialHealthMode::Enforce);
    let lease = eng.acquire(request("retry")).await.unwrap();
    let old = lease.selected_node.node_key;
    let mut next = request("retry");
    next.attempt_no = 3;
    let switched = eng
        .switch(SwitchRequest {
            release_lease_id: lease.lease_id,
            failure: report,
            next_attempt: next,
        })
        .await
        .unwrap();
    assert_ne!(switched.selected_node.node_key, old);
    assert_eq!(eng.node_health_snapshot(&old), (0, 0, false, 0));
    assert!(eng.node_quality(&old).is_none());
    release_ok(&eng, &switched.lease_id);
}

#[tokio::test]
async fn codex_overload_twenty_attempts_never_block_the_only_account() {
    for mode in [
        CredentialHealthMode::Off,
        CredentialHealthMode::Shadow,
        CredentialHealthMode::Enforce,
    ] {
        let (eng, clock) = setup(&["a"], mode);
        for i in 0..20 {
            let lease = eng.acquire(request(&format!("turn-{i}"))).await.unwrap();
            let code = [
                Some("server_is_overloaded"),
                Some("overloaded_error"),
                Some("overloaded"),
                Some("provider_overloaded"),
                None,
            ][i % 5];
            overload(
                &eng,
                lease.lease_id,
                code,
                if code.is_some() { 503 } else { 529 },
            );
            let (until, rank, banned, consecutive) = eng.node_health_snapshot(FIRST);
            assert_eq!((until, banned, consecutive), (0, false, 0));
            assert!(rank > 0);
            assert_eq!(eng.model_cooldown_until_ms(FIRST, "gpt-5.4"), 0);
            assert_eq!(eng.transient_ban_snapshot(FIRST), (0, None, None));
            assert_eq!(eng.anti_avalanche_soft_sinks(FIRST), 0);
        }
        clock.advance_ms(299_999);
        assert!(eng.live_snapshot().nodes[0].sink_seq > 0);
        clock.advance_ms(1);
        assert_eq!(eng.live_snapshot().nodes[0].sink_seq, 0);
        let next = eng.acquire(request("success")).await.unwrap();
        release_ok(&eng, &next.lease_id);
    }
}

#[tokio::test]
async fn codex_overload_softer_rank_preserves_pin_and_clears_on_success() {
    let (eng, _) = setup(&["a", "b"], CredentialHealthMode::Enforce);
    let pin = |id| {
        let mut r = request(id);
        r.pin_node_key = Some(FIRST.into());
        r.is_admin_diagnostic = true;
        r
    };
    let lease = eng.acquire(pin("first")).await.unwrap();
    overload(&eng, lease.lease_id, None, 529);
    let next = eng.acquire(request("new")).await.unwrap();
    assert_eq!(next.selected_node.node_key, "codex_vm:b");
    assert!(next.explain.order.iter().any(|e| e.node == FIRST && e.sunk));
    release_ok(&eng, &next.lease_id);
    let again = eng.acquire(pin("fixed")).await.unwrap();
    assert_eq!(again.selected_node.node_key, FIRST);
    release_ok(&eng, &again.lease_id);
    assert_eq!(eng.node_health_snapshot(FIRST), (0, 0, false, 0));
    let rate = eng.acquire(pin("actual-limit")).await.unwrap();
    release_err(
        &eng,
        &rate.lease_id,
        ErrorClass::RateLimit429,
        429,
        Some(120),
    );
    assert_ne!(eng.model_cooldown_until_ms(FIRST, "gpt-5.4"), 0);
}

#[tokio::test]
async fn codex_overload_does_not_reban_a_half_open_probe() {
    let (eng, clock) = setup(&["a"], CredentialHealthMode::Enforce);
    for i in 0..3 {
        let mut r = request(&format!("timeout-{i}"));
        r.model = format!("model-{i}").into();
        r.is_admin_diagnostic = true;
        r.pin_node_key = Some(FIRST.into());
        let lease = eng.acquire(r).await.unwrap();
        release_err(&eng, &lease.lease_id, ErrorClass::Timeout, 504, None);
    }
    clock.advance_ms(30_000);
    eng.reap_expired();
    let before = eng.transient_ban_snapshot(FIRST);
    assert_eq!(before.2, Some(TransientBanHold::HalfOpen));
    let lease = eng.acquire(request("probe")).await.unwrap();
    overload(&eng, lease.lease_id, Some("server_is_overloaded"), 503);
    assert_eq!(eng.transient_ban_snapshot(FIRST), before);
    clock.advance_ms(1000);
    let recovered = eng.acquire(request("probe-2")).await.unwrap();
    release_ok(&eng, &recovered.lease_id);
    assert_eq!(eng.transient_ban_snapshot(FIRST), (0, None, None));
}

#[tokio::test]
async fn codex_late_feedback_cannot_reverse_a_newer_result_or_reset() {
    for reset in [true, false] {
        let (eng, _) = setup(&["a", "b"], CredentialHealthMode::Enforce);
        let pin = |id| {
            let mut r = request(id);
            r.pin_node_key = Some(FIRST.into());
            r.is_admin_diagnostic = true;
            r
        };
        let old = eng.acquire(pin("old")).await.unwrap();
        let recent = eng.acquire(pin("new")).await.unwrap();
        if reset {
            release_err(
                &eng,
                &recent.lease_id,
                ErrorClass::RateLimit429,
                429,
                Some(90),
            );
            assert_ne!(eng.model_cooldown_until_ms(FIRST, "gpt-5.4"), 0);
            let result = eng.unrest(UnrestRequest {
                node_key: FIRST.into(),
                model_scope: Some("gpt-5.4".into()),
                permanent_only: false,
                clear_ban: true,
                credential_replaced: false,
            });
            assert_eq!(result.cleared_cooldowns, 1);
        } else {
            release_ok(&eng, &recent.lease_id);
        }
        release_err(&eng, &old.lease_id, ErrorClass::RateLimit429, 429, Some(90));
        assert_eq!(eng.model_cooldown_until_ms(FIRST, "gpt-5.4"), 0);
        assert_eq!(eng.node_health_snapshot(FIRST), (0, 0, false, 0));
    }
}

#[tokio::test]
async fn codex_older_success_does_not_clear_new_overload_or_same_slot_rate_limit() {
    let (eng, _) = setup(&["a"], CredentialHealthMode::Off);
    let old = eng.acquire(request("old")).await.unwrap();
    let later = eng.acquire(request("later")).await.unwrap();
    overload(&eng, later.lease_id, Some("server_is_overloaded"), 503);
    eng.commit(CommitRequest {
        lease_id: old.lease_id.clone(),
    });
    release_ok(&eng, &old.lease_id);
    assert_ne!(eng.node_health_snapshot(FIRST).1, 0);
    let old = eng.acquire(request("s1")).await.unwrap();
    let later = eng.acquire(request("s2")).await.unwrap();
    release_err(
        &eng,
        &later.lease_id,
        ErrorClass::RateLimit429,
        429,
        Some(90),
    );
    let before = eng.model_cooldown_until_ms(FIRST, "gpt-5.4");
    release_ok(&eng, &old.lease_id);
    assert_ne!(before, 0);
    assert_eq!(eng.model_cooldown_until_ms(FIRST, "gpt-5.4"), before);
}

#[tokio::test]
async fn codex_reset_fences_only_requested_scope_and_preserves_auth_rejection() {
    let (eng, _) = setup(&["a"], CredentialHealthMode::Off);
    let same = eng.acquire(request("same")).await.unwrap();
    let mut other_req = request("other");
    other_req.model = "gpt-other".into();
    let other = eng.acquire(other_req).await.unwrap();
    let auth = eng.acquire(request("auth")).await.unwrap();
    let stale = eng.codex_stale_marker(&same.lease_id).unwrap();
    let marker = eng.codex_stale_marker(&auth.lease_id).unwrap();
    eng.unrest(UnrestRequest {
        node_key: FIRST.into(),
        model_scope: Some("gpt-5.4".into()),
        permanent_only: false,
        clear_ban: true,
        credential_replaced: false,
    });
    release_err(
        &eng,
        &same.lease_id,
        ErrorClass::RateLimit429,
        429,
        Some(90),
    );
    assert!(stale.load(std::sync::atomic::Ordering::Acquire));
    release_err(
        &eng,
        &other.lease_id,
        ErrorClass::RateLimit429,
        429,
        Some(90),
    );
    assert_ne!(eng.model_cooldown_until_ms(FIRST, "gpt-other"), 0);
    release_err(&eng, &auth.lease_id, ErrorClass::AuthError, 401, None);
    assert!(!marker.load(std::sync::atomic::Ordering::Acquire));
}

#[tokio::test]
async fn explicit_short_codex_limit_does_not_spill_to_other_models() {
    let (eng, _) = setup(&["a"], CredentialHealthMode::Enforce);
    let req = eng.acquire(request("first")).await.unwrap();
    eng.release(ReleaseRequest {
        lease_id: req.lease_id,
        outcome: ReleaseOutcome::Error,
        http_status: Some(429),
        error_class: Some(ErrorClass::RateLimit429),
        error_signature: Some("model_cooldown".into()),
        cooldown_scope: Some("gpt-5.4".into()),
        retry_after_sec: Some(3),
        ..Default::default()
    });
    assert_eq!(
        eng.model_cooldown_until_ms(FIRST, "gpt-5.4"),
        super::fixtures::BAN_T0 + 3000
    );
    assert_eq!(eng.node_health_snapshot(FIRST).1, 0);
    let mut second = request("second");
    second.model = "gpt-other".into();
    assert!(eng.acquire(second).await.is_ok());
}
