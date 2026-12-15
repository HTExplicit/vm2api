; test/harness.mjs. A project's schema is shared across child process starts.
; Each allocation promise has a unique positive identity. Zero = no owner.
; A failed launch used to DROP the borrowed schema. Creation failures and
; explicit cleanup must not evict an unrelated newer allocation. Assumptions:
; callers use explicit drop only for a project that has finished, and cleanup
; runs to completion. The model covers one synchronous ownership decision.
(set-logic QF_LIA)
(declare-const stored Int)
(declare-const waiter Int)
(declare-const fresh Int)
(declare-const priorLive Bool)
(declare-const initializeFailed Bool)
(declare-const launchFailed Bool)
(declare-const requestedDrop Bool)
(assert (and (>= stored 0) (> fresh 0) (> waiter 0) (distinct stored fresh)))
(assert (=> priorLive (and (> stored 0) (not initializeFailed) (not requestedDrop))))
(assert (=> launchFailed (not requestedDrop)))
(define-fun selected () Int (ite (> stored 0) stored fresh))
(define-fun nextStart () Int (ite (> selected 0) selected fresh))
(define-fun owns () Bool (= waiter stored))
(define-fun evict () Bool (and owns (or initializeFailed requestedDrop)))
(define-fun after () Int (ite evict 0 stored))
(define-fun dropped () Bool (and requestedDrop owns (not initializeFailed)))
(define-fun oldDrop () Bool (and launchFailed owns (not initializeFailed)))

(echo "01 Concurrent initializations share the published allocation promise")
(push)
(assert (and (= stored 0) (distinct nextStart fresh)))
(check-sat)
(pop)

(echo "02 A rejected child does not drop a schema still used by a gateway")
(push)
(assert (and priorLive launchFailed (or dropped (distinct stored after))))
(check-sat)
(pop)

(echo "03 A stale waiter cannot erase a newer allocation")
(push)
(assert (and (not owns) (or dropped (distinct stored after))))
(check-sat)
(pop)

(echo "04 A failed allocation that still owns the entry can be retried")
(push)
(assert (and owns initializeFailed (distinct after 0)))
(check-sat)
(pop)

(echo "05 A failed launch cannot request a second allocation as a side effect")
(push)
(assert (and priorLive launchFailed (distinct selected stored)))
(check-sat)
(pop)

(echo "06 Dropping on every failed launch can destroy another active fixture")
(push)
(assert (and priorLive oldDrop))
(check-sat)
(get-value (stored waiter launchFailed oldDrop dropped after))
(pop)

(echo "07 Unconditional deletion would remove a replacement after an earlier failure")
(push)
(assert (and initializeFailed (> stored 0) (distinct waiter stored) (= after stored)))
(check-sat)
(get-value (stored waiter initializeFailed after))
(pop)
