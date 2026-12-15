; In an otherwise passive account with a measured window and no backoff, the
; observation is elapsed exactly at and after reset. All values are milliseconds.
(set-logic QF_LIA)
(declare-const clock Int)(declare-const reset Int)(declare-const offset Int)(declare-const host Int)
(define-fun elapsed ((c Int) (r Int)) Bool (<= r c))
; Shifting the entire history preserves the decision.
(push)(assert (distinct (elapsed clock reset) (elapsed (+ clock offset) (+ reset offset))))(check-sat)(pop)
(push)(assert (= clock reset))(assert (not (elapsed clock reset)))(check-sat)(pop)
; Treating an explicit epoch as absent lets the ambient clock reverse the decision.
(push)(assert (= clock 0))(assert (> reset clock))(assert (>= host reset))
  (assert (distinct (elapsed clock reset) (elapsed (ite (= clock 0) host clock) reset)))(check-sat)(pop)
