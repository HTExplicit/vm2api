//! One policy for non-2xx, pre-commit and committed Codex errors. The
//! downstream protocol and keepalive user-agent are irrelevant to attribution.
use super::{
    AnyUpstreamDecoder, AttemptDiagnostics, ErrorClass, PendingAttemptFailure, TargetChannel,
};
use gateway_platform::codex_oauth::{CodexSignal, CodexSignalKind};
use serde_json::json;

pub(super) fn signal(channel: TargetChannel, decoder: &AnyUpstreamDecoder) -> Option<&CodexSignal> {
    if channel == TargetChannel::CodexOAuth
        && let AnyUpstreamDecoder::Responses(d) = decoder
    {
        return d.codex_signal.as_ref();
    }
    None
}

fn retry(signal: &CodexSignal, header: Option<u64>, now: u64) -> (u64, &'static str) {
    let bound = |v: u64| v.clamp(1, 30 * 86_400);
    if let Some(seconds) = header.or_else(|| {
        let mut h = http::HeaderMap::new();
        h.insert(
            http::header::RETRY_AFTER,
            signal.retry_after.as_deref()?.parse().ok()?,
        );
        crate::quota_headers::parse_retry_after_sec(&h, now)
    }) {
        return (bound(seconds), "retry-after");
    }
    if let Some(at) = signal
        .resets_at
        .and_then(|s| s.checked_mul(1000))
        .filter(|&t| t > now)
    {
        return (bound((at - now).div_ceil(1000)), "resets_at");
    }
    if let Some(secs) = signal.resets_in {
        return (bound(secs), "resets_in_seconds");
    }
    (60, "default")
}

pub(super) fn advise_client(
    channel: TargetChannel,
    decoder: &AnyUpstreamDecoder,
    diag: &AttemptDiagnostics,
    encoder: &mut dyn gateway_proto::wire::ClientStreamEncoder,
    now: u64,
) {
    if let Some(s) = signal(channel, decoder) {
        let (seconds, source) = retry(s, diag.retry_after, now);
        if s.kind != CodexSignalKind::Auth
            && (s.kind != CodexSignalKind::Overload || source == "retry-after")
        {
            encoder.set_error_retry_after(seconds);
        }
    }
}

pub(super) fn siwc_transport(headers: &http::HeaderMap) -> bool {
    headers
        .get("x-codex-transport")
        .is_some_and(|t| t == "ws-siwc" || t == "http-siwc")
}

pub(super) fn apply_http(
    p: &mut PendingAttemptFailure,
    s: &CodexSignal,
    diag: &mut AttemptDiagnostics,
    model: &str,
    now: u64,
    siwc: bool,
) {
    // Preserve only the bounded native pre-output fallback granted by
    // the HTTP classifier. A dispatched SIWC turn needs a different account.
    let native_retry = !siwc && p.retry_same_account;
    apply(p, s, diag, model, now);
    if p.error_class == ErrorClass::Overloaded529 {
        p.retry_same_account = native_retry && p.canonical.retryable;
    }
}

pub(super) fn apply(
    p: &mut PendingAttemptFailure,
    s: &CodexSignal,
    diag: &mut AttemptDiagnostics,
    model: &str,
    now: u64,
) {
    use CodexSignalKind::*;
    if p.canonical.is_context_length_exceeded
        || p.auth_dead
        || matches!(
            p.error_class,
            ErrorClass::PermanentBan | ErrorClass::KernelBusy
        )
    {
        return;
    }
    if (s.kind == Overload && p.quota_exhausted_confirmed == Some(true))
        || (s.kind == RateLimit
            && p.error_class == ErrorClass::QuotaExhausted
            && s.code != "subscription_sharing_usage_limit_exceeded")
    {
        return;
    }
    p.canonical.code = s.code.into();
    p.canonical.status = s.status;
    p.canonical.retryable = true;
    p.scheduler_signature = Some(s.code.into());
    p.retry_same_account = false;
    match s.kind {
        Overload => {
            p.error_class = ErrorClass::Overloaded529;
            p.cooldown_scope = None;
            let (seconds, src) = retry(s, diag.retry_after, now);
            p.retry_after_sec = (src == "retry-after").then_some(seconds);
        }
        Account | Model | RateLimit => {
            let (seconds, source) = retry(s, diag.retry_after, now);
            let account = s.kind == Account;
            p.error_class = if account {
                ErrorClass::QuotaExhausted
            } else {
                ErrorClass::RateLimit429
            };
            p.quota_exhausted_confirmed = Some(account);
            let scope = diag
                .cooldown_scope
                .as_ref()
                .map(|s| s.model.as_str())
                .unwrap_or(model);
            p.cooldown_scope = Some(if account { "*" } else { scope }.into());
            p.retry_after_sec = Some(seconds);
            diag.error_details.insert("cooldown".into(),json!({
                "scope": if account {"account"} else {"model"}, "seconds": seconds, "source":source
            }));
        }
        Auth => {
            p.error_class = ErrorClass::AuthError;
            p.auth_dead = true;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn committed_codex_signals_ignore_client_identity_and_preserve_scope() {
        use gateway_ir::CanonicalStreamError;
        for (code, expected, scope) in [
            ("server_is_overloaded", ErrorClass::Overloaded529, None),
            ("overloaded_error", ErrorClass::Overloaded529, None),
            ("provider_overloaded", ErrorClass::Overloaded529, None),
            ("overloaded", ErrorClass::Overloaded529, None),
            ("usage_limit_reached", ErrorClass::QuotaExhausted, Some("*")),
            ("model_cooldown", ErrorClass::RateLimit429, Some("gpt-5.4")),
            (
                "rate_limit_exceeded",
                ErrorClass::RateLimit429,
                Some("gpt-5.4"),
            ),
        ] {
            let value = json!({"type":"response.failed","response":{"error":{"code":code,"resets_in_seconds":90}}});
            let mut decoder = AnyUpstreamDecoder::Responses(
                gateway_platform::codex_oauth::ResponsesUpstreamEventDecoder::new().managed_codex(),
            );
            let mut out = Vec::new();
            decoder
                .decode_chunk(Some("response.failed"), &value.to_string(), &mut out)
                .unwrap();
            let event = out
                .iter()
                .find_map(|e| {
                    if let gateway_ir::FlatStreamEvent::Error(s) = e {
                        Some(s)
                    } else {
                        None
                    }
                })
                .unwrap();
            let s = signal(TargetChannel::CodexOAuth, &decoder).unwrap();
            let mut p = PendingAttemptFailure::from_canonical(
                CanonicalStreamError::clone(event),
                None,
                false,
            );
            apply(
                &mut p,
                s,
                &mut AttemptDiagnostics::default(),
                "gpt-5.4",
                1000,
            );
            let report = p.to_failure_report(None);
            assert_eq!(report.error_class, expected);
            assert_eq!(report.cooldown_scope.as_deref(), scope);
            if scope.is_some() {
                assert_eq!(report.http_status, 429);
                assert_eq!(report.retry_after_sec, Some(90));
            } else {
                assert_eq!(report.error_signature.as_deref(), Some(code));
                assert!(scheduler_core::health::is_request_scoped_failure(
                    scheduler_proto::NodeType::CodexVm,
                    &report
                ));
            }
        }
    }

    #[test]
    fn siwc_app_limit_inside_invalid_request_uses_429_without_spending_or_clearing_credits() {
        let code = "subscription_sharing_usage_limit_exceeded";
        let error = json!({"type":"invalid_request_error","code":code});
        for (frame, http, seconds) in [
            (json!({"error":error}), 429, 60),
            (
                json!({"error":error,"headers":{"Retry-After":"42"}}),
                400,
                42,
            ),
            (json!({"type":"error","error":error}), 200, 60),
            (
                json!({"type":"response.failed","response":{"error":error},"resets_in_seconds":90}),
                200,
                90,
            ),
        ] {
            let mut decoder = AnyUpstreamDecoder::Responses(
                gateway_platform::codex_oauth::ResponsesUpstreamEventDecoder::for_codex("test"),
            );
            let mut pending = PendingAttemptFailure::from_canonical(
                gateway_ir::CanonicalStreamError {
                    code: code.into(),
                    status: http,
                    message: String::new(),
                    retryable: false,
                    is_context_length_exceeded: false,
                },
                None,
                true,
            );
            let mut diag = AttemptDiagnostics::default();
            if http == 200 {
                let mut events = Vec::new();
                decoder
                    .decode_chunk(frame["type"].as_str(), &frame.to_string(), &mut events)
                    .unwrap();
                assert!(events.iter().any(|e| matches!(e,
                    gateway_ir::FlatStreamEvent::Error(s)
                        if s.status == 429 && s.retryable && s.code == code
                )));
                let signal = signal(TargetChannel::CodexOAuth, &decoder).unwrap();
                apply(&mut pending, signal, &mut diag, "gpt-5.4", 1000);
            } else {
                let signal = CodexSignal::parse(&frame, http).unwrap();
                apply_http(&mut pending, &signal, &mut diag, "gpt-5.4", 1000, true);
            }
            let report = pending.to_failure_report(None);
            assert_eq!(report.http_status, 429);
            assert_eq!(report.error_class, ErrorClass::RateLimit429);
            assert_eq!(report.error_signature.as_deref(), Some(code));
            assert_eq!(report.cooldown_scope.as_deref(), Some("gpt-5.4"));
            assert_eq!(report.retry_after_sec, Some(seconds));
            assert_eq!(report.quota_exhausted_confirmed, Some(false));
            assert!(!pending.retry_same_account);
        }
        let invalid = json!({"error":{"type":"invalid_request_error","code":"validation_error","message":code}});
        assert!(CodexSignal::parse(&invalid, 400).is_none());
        let exhausted = json!({"error":{"code":"credit_balance_exhausted"}});
        assert_eq!(
            CodexSignal::parse(&exhausted, 429).unwrap().kind,
            CodexSignalKind::Account
        );
    }

    #[test]
    fn only_native_pre_output_overload_preserves_an_allowed_same_slot_retry() {
        let v = json!({"error":{"code":"server_is_overloaded"}});
        let signal = CodexSignal::parse(&v, 503).unwrap();
        for (transport, allowed, expected) in [
            ("http-sse", true, true),
            ("http-sse", false, false),
            ("ws-siwc", true, false),
            ("http-siwc", true, false),
        ] {
            // The local adapter owns this header. A remote HTTP fixture
            // cannot set it, since the OAuth client stamps http-sse.
            let mut headers = http::HeaderMap::new();
            headers.insert(
                "x-codex-transport",
                http::HeaderValue::from_static(transport),
            );
            let mut p = PendingAttemptFailure::from_canonical(
                gateway_ir::CanonicalStreamError {
                    code: "server_is_overloaded".into(),
                    status: 503,
                    message: "overloaded".into(),
                    retryable: true,
                    is_context_length_exceeded: false,
                },
                None,
                false,
            );
            p.retry_same_account = allowed;
            apply_http(
                &mut p,
                &signal,
                &mut AttemptDiagnostics::default(),
                "gpt-5.4",
                1000,
                siwc_transport(&headers),
            );
            assert_eq!(p.retry_same_account, expected, "{transport}");
            assert_eq!(p.error_class, ErrorClass::Overloaded529);
            assert!(p.cooldown_scope.is_none());
        }
    }

    #[test]
    fn structured_limit_uses_valid_header_then_future_reset_then_duration() {
        let v = json!({"error":{"type":"model_cooldown","resets_at":105,"resets_in_seconds":90}});
        let s = CodexSignal::parse(&v, 200).unwrap();
        assert_eq!(retry(&s, Some(12), 100_000), (12, "retry-after"));
        assert_eq!(retry(&s, None, 100_000), (5, "resets_at"));
        assert_eq!(retry(&s, None, 105_000), (90, "resets_in_seconds"));
        let s = CodexSignal::parse(&json!({"error_type":"usage_limit_reached"}), 200).unwrap();
        assert_eq!(retry(&s, None, 1), (60, "default"));
    }
}
