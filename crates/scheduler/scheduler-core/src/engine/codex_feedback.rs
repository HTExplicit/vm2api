//! Order GPT feedback by dispatch, not completion time. Only overlapping
//! attempts can be superseded, so there is no permanent map of client model IDs.
use super::SchedulerEngine;
use crate::lease::ActiveLease;
use compact_str::CompactString;
use parking_lot::Mutex;
use scheduler_proto::{ErrorClass, FailureReport, NodeType};
use std::sync::{
    Arc, Weak,
    atomic::{AtomicBool, Ordering},
};

#[derive(Debug, Default)]
pub(crate) struct CodexOrder(Mutex<Window>);

#[derive(Debug, Default)]
struct Window {
    next: u64,
    pending: Vec<Weak<CodexAttempt>>,
}

#[derive(Debug)]
pub(crate) struct CodexAttempt {
    sequence: u64,
    model: CompactString,
    superseded: AtomicBool,
    account_recovered: AtomicBool,
    stale: Arc<AtomicBool>,
}

impl CodexOrder {
    pub(super) fn begin(&self, model: &CompactString) -> Arc<CodexAttempt> {
        let mut window = self.0.lock();
        window.pending.retain(|p| p.strong_count() > 0);
        window.next += 1;
        let ticket = Arc::new(CodexAttempt {
            sequence: window.next,
            model: model.clone(),
            superseded: AtomicBool::new(false),
            account_recovered: AtomicBool::new(false),
            stale: Arc::default(),
        });
        window.pending.push(Arc::downgrade(&ticket));
        ticket
    }

    // Call while holding the same Codex attribution stripe as the actual
    // mutation, including admin resets that find nothing to clear.
    pub(super) fn reset(&self, model: Option<&str>) {
        self.publish(
            u64::MAX,
            model.filter(|v| !v.is_empty() && *v != "*"),
            false,
        );
    }

    fn publish(&self, seq: u64, model: Option<&str>, success: bool) {
        for other in self.0.lock().pending.iter().filter_map(Weak::upgrade) {
            if other.sequence >= seq {
                continue;
            }
            if model.is_none_or(|m| m == other.model) {
                other.superseded.store(true, Ordering::Release);
            }
            if success {
                other.account_recovered.store(true, Ordering::Release);
            }
        }
    }
}

impl SchedulerEngine {
    /// The gateway may send another attempt using the same lease after
    /// repairing a rejected request. Start a new order only on that path.
    pub fn renew_codex_attempt(&self, id: &str) -> Option<Arc<AtomicBool>> {
        let (key, model) = {
            let lease = self.leases.get(id)?;
            lease.feedback.as_ref()?;
            (lease.node_key.clone(), lease.model.clone())
        };
        let next = self.nodes.get(&key)?.codex_order.begin(&model);
        let marker = next.stale.clone();
        self.leases.get_mut(id)?.feedback = Some(next);
        Some(marker)
    }

    pub fn codex_quota_feedback_current(&self, id: &str, account: bool) -> bool {
        let Some(lease) = self.leases.get(id) else {
            return false;
        };
        lease.feedback.as_ref().is_none_or(|t| {
            !t.superseded.load(Ordering::Acquire)
                && !(account && t.account_recovered.load(Ordering::Acquire))
        })
    }

    /// A shared bit lets deferred attempt logging inspect the attribution result
    /// after a switch or release has removed the lease.
    pub fn codex_stale_marker(&self, lease_id: &str) -> Option<Arc<AtomicBool>> {
        Some(self.leases.get(lease_id)?.feedback.as_ref()?.stale.clone())
    }

    // The stripe must be held through the subsequent application of feedback.
    pub(super) fn accept_codex_feedback(
        &self,
        lease: &ActiveLease,
        failure: Option<&FailureReport>,
        terminal: bool,
    ) -> bool {
        let Some(ticket) = &lease.feedback else {
            return true;
        };
        let class = failure.map(crate::health::infer_error_class);
        let auth = matches!(
            class,
            Some(ErrorClass::AuthError | ErrorClass::PermanentBan)
        );
        let account = failure.is_some_and(|f| {
            f.cooldown_scope.as_deref() == Some("*") || class == Some(ErrorClass::QuotaExhausted)
        });
        if !self
            .health_tracker
            .accepts(&lease.node_key, &lease.codex_grant)
            || (!auth
                && (ticket.superseded.load(Ordering::Acquire)
                    || (account && ticket.account_recovered.load(Ordering::Acquire))))
        {
            if terminal {
                ticket.stale.store(true, Ordering::Release);
            }
            return false;
        }
        let affects_health = failure.is_none_or(|f| {
            !crate::health::is_request_scoped_failure(NodeType::CodexVm, f)
                || crate::health::codex_overload(NodeType::CodexVm, f)
        });
        if terminal
            && affects_health
            && let Some(rt) = self.nodes.get(&lease.node_key)
        {
            rt.codex_order.publish(
                ticket.sequence,
                (!(account || auth)).then_some(&ticket.model),
                failure.is_none(),
            );
        }
        true
    }
}
