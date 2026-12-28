//! Only structured provider fields may override transport classification.
//! Keep the small retry hints, never the full terminal frame.
use serde_json::Value;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CodexSignalKind {
    Overload,
    Model,
    Account,
    RateLimit,
    Auth,
}

#[derive(Clone, Debug)]
pub struct CodexSignal {
    pub kind: CodexSignalKind,
    pub code: &'static str,
    pub status: u16,
    pub retry_after: Option<String>,
    pub resets_at: Option<u64>,
    pub resets_in: Option<u64>,
}

fn number(v: &Value) -> Option<u64> {
    let n = v.as_f64().or_else(|| v.as_str()?.parse().ok())?;
    (n.is_finite() && n > 0. && n < u64::MAX as f64).then(|| n.ceil() as u64)
}

impl CodexSignal {
    pub fn parse(body: &Value, http: u16) -> Option<Self> {
        use CodexSignalKind::*;
        let error = [
            &body["error"],
            &body["response"]["error"],
            &body["body"]["error"],
        ]
        .into_iter()
        .find(|v| v.is_object())
        .unwrap_or(body);
        let status = if http >= 400 {
            http
        } else {
            [
                &error["status_code"],
                &error["status"],
                &body["status_code"],
                &body["status"],
            ]
            .into_iter()
            .filter_map(number)
            .find(|n| (400..600).contains(n))
            .unwrap_or(200) as u16
        };
        let fields = [
            &error["upstream_code"],
            &error["code"],
            &body["code"],
            &error["type"],
            &error["error_type"],
            &body["error_type"],
            &body["type"],
        ];
        let has = |s: &str| {
            fields
                .iter()
                .filter_map(|v| v.as_str())
                .any(|f| f.trim().eq_ignore_ascii_case(s))
        };
        let find = |codes: &'static [&'static str]| codes.iter().copied().find(|c| has(c));
        // SIWC wraps its application limit in invalid_request_error, including
        // inside HTTP 200 response.failed events. A generic validation error
        // without this structured code must still stay request-scoped.
        const SHARING_LIMIT: &str = "subscription_sharing_usage_limit_exceeded";
        if find(&[
            "runtime_queue_full",
            "slot_busy",
            "pool_overloaded",
            "no_capacity",
            "request_cancelled",
        ])
        .is_some()
            || (has("invalid_request_error") && !has(SHARING_LIMIT))
            || matches!(status, 403 | 408 | 499 | 504)
        {
            return None;
        }
        let (kind, code, status) =
            if status == 401 || has("authentication_error") || has("authentication") {
                if http >= 400 {
                    return None;
                }
                (Auth, "authentication_error", 401)
            } else if has("model_cooldown") {
                (Model, "model_cooldown", 429)
            } else if let Some(code) = find(&[
                "usage_limit_reached",
                "insufficient_quota",
                "credit_balance_exhausted",
            ]) {
                (Account, code, 429)
            } else if let Some(code) = find(&[SHARING_LIMIT, "rate_limit_exceeded"]) {
                (RateLimit, code, 429)
            } else if matches!(status, 200 | 429 | 500 | 502 | 503 | 529)
                && let Some(code) = find(&[
                    "server_is_overloaded",
                    "overloaded_error",
                    "overloaded",
                    "provider_overloaded",
                ])
                .or_else(|| (status == 529).then_some("provider_overloaded"))
            {
                (Overload, code, if status == 200 { 503 } else { status })
            } else if let Some(code) = find(&["rate_limit_error", "rate_limit"]) {
                // A generic HTTP 429 envelope must not hide a specific
                // provider overload code. Explicit limits take priority above.
                (RateLimit, code, 429)
            } else if status == 429 && http < 400 {
                (RateLimit, "rate_limit_exceeded", 429)
            } else {
                return None;
            };
        let retry_after = [body, error, &body["response"]].into_iter().find_map(|v| {
            let (_, value) = v["headers"]
                .as_object()?
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case("retry-after"))?;
            value
                .as_str()
                .filter(|s| s.len() <= 128)
                .map(str::to_owned)
                .or_else(|| number(value).map(|s| s.to_string()))
        });
        let hint = |field: &str| number(&error[field]).or_else(|| number(&body[field]));
        Some(Self {
            kind,
            code,
            status,
            retry_after,
            resets_at: hint("resets_at"),
            resets_in: hint("resets_in_seconds"),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn quota_and_auth_precede_overload_and_generic_failures_stay_generic() {
        for (event, status, kind) in [
            (
                json!({"response":{"error":{"type":"model_cooldown","code":"overloaded"}}}),
                200,
                CodexSignalKind::Model,
            ),
            (
                json!({"error_type":"subscription_sharing_usage_limit_exceeded"}),
                400,
                CodexSignalKind::RateLimit,
            ),
            (
                json!({"error":{"code":"server_is_overloaded","type":"rate_limit_error"}}),
                429,
                CodexSignalKind::Overload,
            ),
            (
                json!({"error":{"upstream_code":"provider_overloaded"}}),
                429,
                CodexSignalKind::Overload,
            ),
            (
                json!({"status":401,"code":"overloaded"}),
                200,
                CodexSignalKind::Auth,
            ),
            (json!({}), 529, CodexSignalKind::Overload),
        ] {
            assert_eq!(CodexSignal::parse(&event, status).unwrap().kind, kind);
        }
        for status in [401, 403, 499, 504] {
            assert!(CodexSignal::parse(&json!({"code":"overloaded"}), status).is_none());
        }
        assert!(
            CodexSignal::parse(&json!({"error":{"message":"server_is_overloaded"}}), 503).is_none()
        );
        assert!(
            CodexSignal::parse(
                &json!({"error":{"type":"overloaded_error","code":"slot_busy"}}),
                503
            )
            .is_none()
        );
    }
}
