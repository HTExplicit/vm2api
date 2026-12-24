//! Optional key preference. Only an authenticated native Codex account snapshot
//! can establish a speed entitlement. Keep the final scheduler pass unrestricted.
use super::{AcquireRequest, Arc, HashMap, LeaseGuard, NodeKey, SchedulerEngine, Value};
use scheduler_proto::{AcquireResponse, FailureReport, ScheduleError};

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug, Default)]
pub(super) enum Tier {
    #[default]
    Standard,
    Fast,
    Ultra,
}

impl Tier {
    pub(super) fn wire(self) -> Option<&'static str> {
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

    // Only the first admission attempt can consume the previous lease.
    pub(super) async fn acquire(
        &self,
        engine: &Arc<SchedulerEngine>,
        request: AcquireRequest,
        mut previous: Option<(LeaseGuard, FailureReport)>,
        deadline: tokio::time::Instant,
    ) -> Result<(AcquireResponse, LeaseGuard), ScheduleError> {
        let mut pass = |req: AcquireRequest| {
            let switch = previous.take();
            async move {
                if let Some((guard, failure)) = switch {
                    guard.switch_to_before(failure, req, deadline).await
                } else {
                    engine
                        .acquire_with_deadline(req, Some(deadline))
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
        p.resolve(&json!({"fast_only":"fast", "ultrafast_capable":"fast"}));
        assert_eq!(p.best(&ultra), Tier::Fast);
        assert_eq!(p.best(&NodeKey::from("unknown")), Tier::Standard);
    }
}
