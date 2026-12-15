; Exact decimal reference only. Inputs below are tenths of a 1e-8 cost unit.
; Math.round ties go toward positive infinity. div has floor semantics here.
; The generated tests separately compare the actual JavaScript doubles, including
; adversarial values next to a tie. No real-number claim is made for those doubles.
(set-logic QF_LIA)
(declare-const carried Int)
(declare-const x Int)
(declare-const y Int)
(define-fun rounded ((v Int)) Int (div (+ v 5) 10))
(define-fun aligned () Int (rounded (* 10 (+ carried (rounded x)))))
(define-fun narrow () Int (rounded (+ (* 10 carried) x)))
(define-fun each () Int (+ (rounded x) (rounded y)))

(echo "01 An exact whole unit stays fixed under rounding")
(push)
(assert (distinct (rounded (* 10 carried)) carried))
(check-sat)
(pop)

(echo "02 Rounding a partial and then adding preserves the aligned accumulator")
(push)
(assert (distinct aligned (+ carried (rounded x))))
(check-sat)
(pop)

(echo "03 The narrow window rounds after adding the raw partial")
(push)
(assert (distinct narrow (+ carried (rounded x))))
(check-sat)
(pop)

(echo "04 The tie on either side of zero rounds toward positive infinity")
(push)
(assert (or (distinct (rounded (- 5)) 0) (distinct (rounded 5) 1)))
(check-sat)
(pop)

(echo "05 Rounding residual stays in the half-open nearest-unit interval")
(push)
(assert (or (< (- x (* 10 (rounded x))) (- 5)) (>= (- x (* 10 (rounded x))) 5)))
(check-sat)
(pop)

(echo "06 Deferring all rounding until the end can move the total by a unit")
(push)
(assert (and (= x 4) (= y 4) (distinct each (rounded (+ x y)))))
(check-sat)
(get-value (x y each (rounded (+ x y))))
(pop)
