//! Optional key preference. Only an authenticated native Codex account snapshot
//! can establish a speed entitlement. Keep the final scheduler pass unrestricted.
use super::{AcquireRequest, Arc, HashMap, LeaseGuard, NodeKey, SchedulerEngine, Value};
use scheduler_proto::{AcquireResponse, FailureReport, ScheduleError};

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug, Default)]
pub(crate) enum Tier {
    #[default]
    Standard,
    Fast,
    Ultra,
}

impl Tier {
    pub(super) fn label(self) -> &'static str {
        self.wire().unwrap_or("default")
    }

    /// The selected slot and model stay fixed. A stale, missing or narrower
    /// catalog can only lower a key preference, never confer a new privilege.
    pub(crate) fn apply_to(
        &mut self,
        envelope: &mut gateway_platform::codex_oauth::CodexKernelEnvelope,
        row: Option<&Value>,
    ) {
        let model = envelope.body.model.rsplit('/').next().unwrap_or_default();
        *self = row
            .filter(|r| r["id"] == model)
            .map(|r| Support::from_row(r, model))
            .unwrap_or_default()
            .best(*self);
        envelope.set_service_tier(self.wire());
    }

    pub(super) fn record(self, trace: &mut Value) {
        if trace["sent"] != self.label() {
            trace["sent"] = self.label().into();
            trace["fallback"] = "capability_changed".into();
        }
    }

    pub(crate) fn wire(self) -> Option<&'static str> {
        match self {
            Self::Standard => None,
            Self::Fast => Some("priority"),
            Self::Ultra => Some("ultrafast"),
        }
    }
}

#[derive(Clone, Copy, Default)]
pub(super) struct Support {
    fast: bool,
    ultra: bool,
}

impl Support {
    pub(super) fn from_row(row: &Value, model: &str) -> Self {
        let catalog = &row["catalog"];
        let mut support = Self::default();
        if row["visible"] == true && catalog["supported_in_api"] == true {
            for item in catalog["service_tiers"].as_array().into_iter().flatten() {
                match item["id"].as_str() {
                    Some("priority" | "fast") => support.fast = true,
                    // Only the SIWC catalog can establish Astra Ultrafast support.
                    Some("ultrafast") if model != "gpt-6.2-astra" || row["siwc"] == true => {
                        support.ultra = true
                    }
                    _ => {}
                }
            }
        }
        support
    }

    pub(super) fn best(self, target: Tier) -> Tier {
        if self.ultra && target == Tier::Ultra {
            Tier::Ultra
        } else if self.fast && target >= Tier::Fast {
            Tier::Fast
        } else {
            Tier::Standard
        }
    }
}

#[derive(Default)]
pub(super) struct SpeedPlan {
    pub(super) accounts: HashMap<NodeKey, Support>,
    pub(super) target: Tier,
}

impl SpeedPlan {
    pub(super) fn resolve(&mut self, policy: &Value) {
        let fast = self.accounts.values().any(|a| a.fast);
        let ultra = self.accounts.values().any(|a| a.ultra);
        let group = if ultra {
            "ultrafast_capable"
        } else {
            "fast_only"
        };
        self.target = match policy[group].as_str() {
            Some("ultrafast") if ultra => Tier::Ultra,
            Some("fast") if fast => Tier::Fast,
            _ => Tier::Standard,
        };
    }

    pub(super) fn best(&self, key: &NodeKey) -> Tier {
        self.accounts
            .get(key)
            .copied()
            .unwrap_or_default()
            .best(self.target)
    }

    pub(super) fn for_pool(
        &self,
        policy: scheduler_proto::ServiceTierPolicy,
        key: &NodeKey,
    ) -> Option<Tier> {
        (policy == scheduler_proto::ServiceTierPolicy::FollowClient
            && self.target != Tier::Standard)
            .then(|| self.best(key))
    }

    // Only the first admission attempt can consume the previous lease.
    pub(super) async fn acquire(
        &self,
        engine: &Arc<SchedulerEngine>,
        request: AcquireRequest,
        mut previous: Option<(LeaseGuard, FailureReport)>,
        deadline: tokio::time::Instant,
        turn: Option<scheduler_core::engine::CodexTurn>,
    ) -> Result<(AcquireResponse, LeaseGuard), ScheduleError> {
        let mut pass = |req: AcquireRequest| {
            let switch = previous.take();
            async move {
                if let Some((guard, failure)) = switch {
                    guard.switch_to_before(failure, req, deadline).await
                } else {
                    engine
                        .acquire_with_codex_turn(req, deadline, turn)
                        .await
                        .map(|acq| {
                            let guard = LeaseGuard::with_node(
                                Arc::clone(engine),
                                acq.lease_id.clone(),
                                acq.selected_node.node_key.clone(),
                            );
                            (acq, guard)
                        })
                }
            }
        };
        // An explicitly forced pool must not prefer accounts for a key's higher tier.
        if self.target != Tier::Standard
            && engine
                .config_snapshot()
                .get_pool(&request.origin_pool_id)
                .is_some_and(|pool| {
                    pool.service_tier_policy != scheduler_proto::ServiceTierPolicy::FollowClient
                })
        {
            return pass(request).await;
        }
        for tier in [Tier::Ultra, Tier::Fast] {
            if self.target < tier || !self.accounts.keys().any(|k| self.best(k) == tier) {
                continue;
            }
            let mut preferred = request.clone();
            preferred.no_queue = true;
            preferred.exclude_nodes.extend(
                self.accounts
                    .keys()
                    .filter(|k| self.best(k) < tier)
                    .cloned(),
            );
            match pass(preferred).await {
                Err(
                    ScheduleError::PoolExhausted { .. }
                    | ScheduleError::NodeBusy { .. }
                    | ScheduleError::SessionNodeBusy { .. }
                    | ScheduleError::PoolQueueFull { .. },
                ) => continue,
                other => return other,
            }
        }
        pass(request).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn envelope(passthrough: bool) -> gateway_platform::codex_oauth::CodexKernelEnvelope {
        let body = json!({
            "model":"openai/gpt-6.2-astra",
            "service_tier":"ultrafast",
            "reasoning":{"effort":"disabled"},
            "input":[{"type":"function_call_output","call_id":"c","output":"ok"}]
        });
        let mut env: gateway_platform::codex_oauth::CodexKernelEnvelope =
            serde_json::from_value(json!({
                "body":body, "headers":{"x-codex-routing-hint":"model=openai/gpt-6.2-astra;tier=ultrafast"},
                "session":{"session_id":"fixture","previous_response_id":"resp_parent"}, "stream":true
            })).unwrap();
        if passthrough {
            env.body.raw_passthrough = body.as_object().cloned();
        }
        env
    }

    #[test]
    fn final_speed_recheck_only_downgrades_and_preserves_a_bound_turn() {
        let row = json!({"id":"gpt-6.2-astra","siwc":true,"visible":true,
            "catalog":{"supported_in_api":true,"service_tiers":[{"id":"priority"},{"id":"ultrafast"}]}});
        let mut native = row.clone();
        native["siwc"] = false.into();
        let mut other = row.clone();
        other["id"] = "other".into();
        let mut hidden = row.clone();
        hidden["visible"] = false.into();
        for (planned, live, expected) in [
            (Tier::Ultra, Some(&row), Tier::Ultra),
            (Tier::Fast, Some(&row), Tier::Fast),
            (Tier::Standard, Some(&row), Tier::Standard),
            (Tier::Ultra, Some(&native), Tier::Fast),
            (Tier::Ultra, Some(&hidden), Tier::Standard),
            (Tier::Ultra, Some(&other), Tier::Standard),
            (Tier::Fast, None, Tier::Standard),
            (Tier::Ultra, None, Tier::Standard),
        ] {
            for raw in [false, true] {
                let mut env = envelope(raw);
                let mut sent = planned;
                let mut trace =
                    json!({"target":"ultrafast", "sent":planned.label(), "fallback":"capacity"});
                sent.apply_to(&mut env, live);
                sent.record(&mut trace);
                assert_eq!(sent, expected);
                assert_eq!(trace["target"], "ultrafast");
                assert_eq!(trace["sent"], expected.label());
                assert_eq!(
                    trace["fallback"],
                    if planned == sent {
                        "capacity"
                    } else {
                        "capability_changed"
                    }
                );
                let wire = serde_json::to_value(&env.body).unwrap();
                assert_eq!(
                    wire.get("service_tier").and_then(Value::as_str),
                    expected.wire()
                );
                assert_eq!(env.body.service_tier.as_deref(), expected.wire());
                assert_eq!(wire["input"][0]["call_id"], "c");
                assert_eq!(wire["reasoning"]["effort"], "disabled");
                assert_eq!(
                    env.session.previous_response_id.as_deref(),
                    Some("resp_parent")
                );
                let suffix = expected
                    .wire()
                    .map(|s| format!(";tier={s}"))
                    .unwrap_or_default();
                assert_eq!(
                    env.headers["x-codex-routing-hint"],
                    format!("model=openai/gpt-6.2-astra{suffix}")
                );
            }
        }
    }

    #[test]
    fn scoped_tiers_and_siwc_boundary() {
        let mut p = SpeedPlan::default();
        let policy = json!({"fast_only":"inherit", "ultrafast_capable":"ultrafast"});
        let fast: NodeKey = "codex_vm:a".into();
        let ultra: NodeKey = "codex_vm:b".into();
        let row = json!({"visible":true,"catalog":{"supported_in_api":true,"service_tiers":[{"id":"priority"},{"id":"ultrafast"}]}});
        p.accounts
            .insert(fast.clone(), Support::from_row(&row, "gpt-6.2-astra"));
        p.resolve(&policy);
        assert_eq!(p.target, Tier::Standard);
        p.accounts
            .insert(ultra.clone(), Support::from_row(&row, "gpt-6.2-sol"));
        p.resolve(&policy);
        assert_eq!(p.best(&fast), Tier::Fast);
        assert_eq!(p.best(&ultra), Tier::Ultra);
        use scheduler_proto::ServiceTierPolicy::{FollowClient, ForceFast, ForceStandard};
        assert_eq!(p.for_pool(FollowClient, &ultra), Some(Tier::Ultra));
        assert_eq!(p.for_pool(ForceFast, &ultra), None);
        assert_eq!(p.for_pool(ForceStandard, &ultra), None);
        p.resolve(&json!({"fast_only":"fast", "ultrafast_capable":"fast"}));
        assert_eq!(p.best(&ultra), Tier::Fast);
        assert_eq!(p.best(&NodeKey::from("unknown")), Tier::Standard);
    }
}
