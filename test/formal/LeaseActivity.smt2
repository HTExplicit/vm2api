; One nonempty VM name and one lease. Counts for all other leases
; are unconstrained except for nonnegativity. The projection is inductive.
; State 0 = absent, 1 = this VM, 2 = different VM or a switch retaining only its gate.
; Op 0 = track, 1 = untrack, 2 = switch out, 3 = reset, 4 = read.
(set-logic QF_LIA)
(declare-const state Int)
(declare-const op Int)
(declare-const target Bool)
(declare-const pending Bool)
(declare-const others Int)
(declare-const own Bool)
(assert (and (<= 0 state) (<= state 2) (<= 0 op) (<= op 4) (>= others 0)))
(define-fun starts () Bool (and (= op 0) (= state 0) (not pending)))
(define-fun before () Int (+ others (ite (= state 1) 1 0)))
(define-fun post () Int
  (ite (or (= op 1) (= op 3)) 0
    (ite (and (= op 2) (not (= state 0))) 2
      (ite starts (ite target 1 2) state))))
(define-fun index () Int
  (ite (= op 3) 0
    (+ before (ite (and starts target) 1 0)
              (ite (and (= state 1) (or (= op 1) (= op 2))) (- 1) 0))))
(define-fun scan () Int (+ (ite (= op 3) 0 others) (ite (= post 1) 1 0)))
(define-fun exclude () Int (- index (ite (and own (= post 1)) 1 0)))
(define-fun filtered () Int (+ (ite (= op 3) 0 others) (ite (and (not own) (= post 1)) 1 0)))
; The snapshot scans first occurrences until their count equals the number
; of populated slots. Seen slots form a subset because counts are exact.
(declare-const populated Int)
(declare-const seen Int)
(declare-const missing Int)
(assert (and (>= seen 0) (>= missing 0) (= populated (+ seen missing))))
(declare-const secondA Int)
(declare-const firstA Int)
(declare-const firstB Int)
; Surviving ordinal for A is secondA when its old first member retires.
(assert (and (<= 0 firstA) (< firstA secondA) (distinct firstA firstB) (distinct secondA firstB) (>= firstB 0)))

(echo "01 The per-slot count agrees with filtering all active leases after a step")
(push)
(assert (distinct index scan))
(check-sat)
(pop)

(echo "02 The owner subtraction agrees with filtering by both slot and lease identity")
(push)
(assert (distinct exclude filtered))
(check-sat)
(pop)

(echo "03 Effective in-flight counts are bounded even after duplicate removals")
(push)
(assert (or (< exclude 0) (> exclude index)))
(check-sat)
(pop)

(echo "04 Duplicate admissions cannot move or double-count an existing lease")
(push)
(assert (and (= op 0) (> state 0) (or (distinct state post) (distinct index before))))
(check-sat)
(pop)

(echo "05 A late admission cannot re-add a completed lease with an outstanding release")
(push)
(assert (and (= op 0) pending (= state 0) (> post 0)))
(check-sat)
(pop)

(echo "06 A switch stops counting this VM but preserves the outgoing gate")
(push)
(assert (and (= op 2) (= state 1) (or (= post 0) (distinct index (- before 1)))))
(check-sat)
(pop)

(echo "07 A complete set of first occurrences cannot skip a populated slot")
(push)
(assert (and (= seen populated) (> missing 0)))
(check-sat)
(pop)

(echo "08 Returning the original count map can change JSON order after the first A retires")
(push)
(assert (and (< firstA firstB) (< firstB secondA)))
(check-sat)
(get-value (firstA firstB secondA))
(pop)

(echo "09 Subtracting an owner on another slot would undercount the result")
(push)
(assert (and own (= state 2) (= op 4) (> before 0) (< (- before 1) filtered)))
(check-sat)
(get-value (state others before filtered))
(pop)
