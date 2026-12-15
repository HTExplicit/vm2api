; Page waits execute on a single event loop. Finish removes listeners and
; clears the deadline in the same step. An outstanding inspection may still
; settle later. This checks safety, not progress if the event loop blocks.
(set-logic ALL)
(declare-datatypes () ((Event close cancel timeout match failure changed retry)))
(declare-datatypes () ((State (state (done Bool) (outcome Event) (listeners Int)
                                   (deadline Bool) (poll Bool) (inspecting Bool)))))
(define-fun ends ((e Event)) Bool (not (or (= e changed) (= e retry))))
(define-fun terminate ((e Event)) State (state true e 0 false false false))
(define-fun good ((s State)) Bool
  (ite (done s)
    (and (= (listeners s) 0) (not (deadline s)) (not (poll s)) (not (inspecting s)) (ends (outcome s)))
    (and (>= (listeners s) 1) (deadline s) (not (and (poll s) (inspecting s))))))
(define-fun initial ((closed Bool) (aborted Bool)) State
  (ite aborted (terminate cancel) (ite closed (terminate close) (state false changed 2 true false true))))
(define-fun advance ((s State) (e Event)) State
  (ite (done s) s
    (ite (ends e) (terminate e)
      (state false (outcome s) (listeners s) true (= e retry) (= e changed)))))
(declare-const s State)
(declare-const a Event)
(declare-const b Event)
(declare-const closed Bool)
(declare-const aborted Bool)
(assert (good s))
(push)(assert (not (good (initial closed aborted))))(check-sat)(pop)
(push)(assert (not (good (advance s a))))(check-sat)(pop)
(push)(assert (done s))(assert (distinct s (advance s a)))(check-sat)(pop)
(push)(assert (not (done s)))(assert (ends a))(assert (distinct (advance (advance s a) b) (terminate a)))(check-sat)(pop)
(push)(assert (ends a))(assert (poll (advance (advance s a) retry)))(check-sat)(pop)
(push)(assert (or aborted closed))(assert (> (listeners (initial closed aborted)) 0))(check-sat)(pop)
; Starting a listener on an already closed page could leave it waiting for
; a close event that has already occurred.
(push)(assert closed)(assert (not aborted))(assert (not (done (initial false aborted))))
(check-sat)(get-value (closed aborted (initial false aborted) (initial closed aborted)))(pop)
; If a stale promise was allowed to schedule after finish it could re-arm a poll.
(define-fun unguardedRetry ((s State)) State
  (state (done s) (outcome s) (listeners s) (deadline s) true false))
(push)(assert (not (done s)))(assert (ends a))(assert (not (good (unguardedRetry (advance s a)))))
(check-sat)(get-value (a (advance s a) (unguardedRetry (advance s a))))(pop)
; Simultaneous events have no global priority. Order matters.
(push)(assert (not (done s)))(assert (ends a))(assert (ends b))
(assert (distinct (advance (advance s a) b) (advance (advance s b) a)))
(check-sat)(get-value (a b (advance (advance s a) b) (advance (advance s b) a)))(pop)

; For any number of invalidations during one in-flight inspection a pending
; recheck suffices. A terminal result suppresses it.
(declare-const changes Int)
(assert (>= changes 0))
(define-fun replay ((n Int) (finished Bool)) Int (ite (and (> n 0) (not finished)) 1 0))
(push)(assert (> changes 0))(assert (distinct (replay changes false) 1))(check-sat)(pop)
(push)(assert (> (replay changes true) 0))(check-sat)(pop)
