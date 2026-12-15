; Pre-compensation states. See ProxyBindingUndo for the guarded rollback.

; One slot and one guarded operation. The state models observations at
; publication and handoff, not an atomic transaction spanning the pool,
; slot JSON and database. Positive ids identify a bound exit.
(set-logic QF_LIA)
(declare-const initial Int)(declare-const target Int)(declare-const newer Int)
(declare-const affects Bool)(declare-const canceled Bool)(declare-const applied Bool)
(declare-const written Bool)(declare-const superseded Bool)(declare-const priorOff Bool)
(assert (and (> initial 0) (>= target 0) (> newer 0)))
(define-fun mayApply () Bool (and affects (not canceled) applied))
(define-fun publish () Bool (and mayApply written))
(define-fun slot () Int (ite publish target initial))
(define-fun pool () Int (ite mayApply target initial))
(define-fun disabled () Bool (or priorOff (and publish (= target 0))))
(define-fun final () Int (ite superseded newer slot))
(define-fun duplicateWrite () Int (ite (and publish (> target 0)) target final))

(echo "01 A failed browser close or unrelated operation cannot change the slot")
(push)
(assert (and (or canceled (not affects)) (or publish (distinct slot initial))))
(check-sat)
(pop)

(echo "02 A committed detach never exposes a schedulable unbound slot")
(push)
(assert (and publish (= slot 0) (not disabled)))
(check-sat)
(pop)

(echo "03 The operator switch is never reopened on detach")
(push)
(assert (and priorOff publish (not disabled)))
(check-sat)
(pop)

(echo "04 No second file write can undo a newer selection")
(push)
(assert (and superseded (distinct final newer)))
(check-sat)
(pop)

(echo "05 A second publication could overwrite an intervening rebind")
(push)
(assert (and superseded publish (distinct duplicateWrite newer)))
(check-sat)
(get-value (target newer slot final duplicateWrite))
(pop)

(echo "06 A two-step detach can expose an unbound but enabled intermediate state")
(push)
(assert (and publish (= target 0) (not priorOff) disabled))
(check-sat)
(get-value (initial slot priorOff disabled))
(pop)

(echo "07 A storage failure after pool mutation can still leave different resources out of sync")
(push)
(assert (and mayApply (not written) (distinct pool slot)))
(check-sat)
(get-value (initial target pool slot written))
(pop)
