; Queue positions are integers; operation completion and a caller's own abort
; use the first posted reaction. Closing attempts are single owner transitions.
(set-logic QF_LIA)
(declare-const work Int)
(declare-const cancel-a Int)
(declare-const cancel-b Int)
(declare-const joined Int)
(declare-const notify Int)
(declare-const exit Int)
(declare-const retry Int)
(declare-const forget-first Bool)
(declare-const forget-join Bool)
(declare-const persisted Bool)
(declare-const exit-ok Bool)
(define-fun result-time ((abort Int)) Int (ite (< work abort) work abort))

; A later cancellation cannot displace an operation whose reaction was queued first.
(push)
(assert (and (< work cancel-a) (distinct work (result-time cancel-a))))
(check-sat)
(pop)
; One cancelled waiter cannot cancel its peer's operation.
(push)
(assert (and (< cancel-a work) (< work cancel-b) (= (result-time cancel-b) cancel-a)))
(check-sat)
(pop)
; Completing the work cannot change a caller's earlier observed cancellation.
(push)
(assert (and (< cancel-a work) (> (result-time cancel-a) cancel-a)))
(check-sat)
(pop)
; A pending close is published before its first synchronous observer.
(push)
(assert (and (<= joined notify) (<= notify retry) (< retry exit) (< retry joined)))
(check-sat)
(pop)
; A joining request can strengthen a close to forget, even across a failed attempt.
(push)
(assert (and forget-join (not (or forget-first forget-join))))
(check-sat)
(pop)
; A failed physical exit keeps the job. A successful retry releases ownership.
(define-fun owned-after () Bool (not exit-ok))
(push)
(assert (or (and (not exit-ok) (not owned-after)) (and exit-ok owned-after)))
(check-sat)
(pop)
; Publishing the latch after notifying permits an observer to start a second close.
(push)
(assert (and (<= notify retry) (< retry joined) (< joined exit)))
(check-sat)
(get-value (notify retry joined exit))
(pop)
; Returning early on a join before merging forget loses the stronger request.
(push)
(assert (and (not forget-first) forget-join persisted))
(check-sat)
(get-value (forget-first forget-join persisted))
(pop)
; Two callers of one task can legitimately see different results.
(push)
(assert (and (< cancel-a work) (< work cancel-b) (distinct (result-time cancel-a) (result-time cancel-b))))
(check-sat)
(get-value (cancel-a work cancel-b))
(pop)

; The cursor is the first still-owned stage. Treat one physical close step as
; an atomic transition. A caller joining a published attempt performs no step.
(declare-const stages Int)
(declare-const cursor Int)
(declare-const completed-stage Int)
(declare-const succeeded Bool)
(declare-const joiner Bool)
(assert (> stages 0))
(assert (and (<= 0 cursor) (<= cursor stages)))
(define-fun advance ((at Int) (ok Bool) (joining Bool)) Int
  (ite (and (not joining) (< at stages) ok) (+ at 1) at))
(define-fun next () Int (advance cursor succeeded joiner))
; Base and induction step: the owned suffix always stays in bounds.
(push)
(assert (or (< next 0) (> next stages) (< next cursor) (> next (+ cursor 1))))
(check-sat)
(pop)
; A failed stage or a joiner cannot consume any resource.
(push)
(assert (and (or (not succeeded) joiner) (distinct next cursor)))
(check-sat)
(pop)
; Once a stage is past the cursor it never becomes the next stage again.
(push)
(assert (and (<= 0 completed-stage) (< completed-stage cursor) (<= next completed-stage)))
(check-sat)
(pop)
; A failure followed by a successful owner retry advances exactly one stage.
(push)
(assert (and (< cursor stages) (distinct (advance (advance cursor false false) true false) (+ cursor 1))))
(check-sat)
(pop)
; All later retries after the final resource has been released are inert.
(push)
(assert (and (= cursor stages) (distinct next stages)))
(check-sat)
(pop)
; A rollback-to-zero implementation repeats a previously successful stage.
(push)
(define-fun broken-retry () Int (ite succeeded next 0))
(assert (and (= stages 2) (= cursor 1) (not succeeded) (= completed-stage 0) (= broken-retry completed-stage)))
(check-sat)
(get-value (stages cursor succeeded completed-stage broken-retry))
(pop)
; A legal three-stage trace can fail the middle step twice before continuing.
(push)
(assert (and (= stages 3) (= cursor 1) (= (advance (advance cursor false false) false false) cursor)
             (= (advance cursor true false) 2)))
(check-sat)
(get-value (stages cursor))
(pop)

; Live native promise only. Joining either installs the dispatcher or reuses
; it. Cancellation releases a waiter. Settlement removes the registry entry.
(declare-const attached Bool)
(declare-const handlers Int)
(declare-const waiting Int)
(declare-const event Int) ; 0 join, 1 cancel, 2 settle
(define-fun valid ((registered Bool) (physical Int) (callers Int)) Bool
  (and (>= callers 0) (= physical (ite registered 1 0)) (=> (> callers 0) registered)))
(define-fun physical-next () Int
  (ite (= event 2) 0 (+ handlers (ite (and (= event 0) (not attached)) 1 0))))
(define-fun callers-next () Int
  (ite (= event 0) (+ waiting 1) (ite (= event 1) (- waiting 1) 0)))
(define-fun registered-next () Bool (and (distinct event 2) (or attached (= event 0))))
(assert (and (<= 0 event) (<= event 2) (=> (= event 1) (> waiting 0))))
; Empty base case and inductive bound of one physical completion callback.
(push)
(assert (not (valid false 0 0)))
(check-sat)
(pop)
(push)
(assert (and (valid attached handlers waiting) (not (valid registered-next physical-next callers-next))))
(check-sat)
(pop)
; With the last waiter gone, another join reuses its still-registered handler.
(push)
(assert (and (valid attached handlers waiting) attached (= waiting 0) (= event 0)
             (distinct physical-next handlers)))
(check-sat)
(pop)
; Dropping registration when the last caller leaves retains the old physical
; callback and lets the next join attach a second one to the pending job.
(push)
(assert (and (valid attached handlers waiting) attached (= waiting 0) (= event 0)
             (= (+ handlers (ite (= waiting 0) 1 0)) 2)))
(check-sat)
(get-value (waiting handlers event))
(pop)
