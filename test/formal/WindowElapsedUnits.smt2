; Time is in bounded-range exact integer milliseconds; logical time has
; already been parsed. This represents the input to elapsedPct before
; division and display rounding. No claim about JavaScript floating point.
(set-logic QF_LIA)
(declare-const minutes Int)
(declare-const now Int)
(declare-const reset Int)
(declare-const used Int)
(assert (and (> minutes 0) (<= minutes 10080) (<= 0 now) (<= now 9000000000000) (<= 0 reset) (<= reset 9000000000000)))
(define-fun span () Int (* minutes 60000))
(define-fun start () Int (- reset span))
(define-fun elapsed ((t Int)) Int
  (ite (>= t reset) (- 1) (ite (< t start) 0 (- t start))))
(define-fun capped () Int (ite (< used 0) 0 (ite (> used 100) 100 used)))

(echo "01 An active window never reports negative progress or more than one full span")
(push)
(assert (and (< now reset) (or (< (elapsed now) 0) (>= (elapsed now) span))))
(check-sat)
(pop)

(echo "02 Elapsed plus remaining equals the configured span after the start")
(push)
(assert (and (>= now start) (< now reset) (distinct (+ (elapsed now) (- reset now)) span)))
(check-sat)
(pop)

(echo "03 Before the start the elapsed numerator is zero")
(push)
(assert (and (< now start) (distinct (elapsed now) 0)))
(check-sat)
(pop)

(echo "04 Elapsed progress is monotone until reset")
(push)
(assert (and (< (+ now 1) reset) (> (elapsed now) (elapsed (+ now 1)))))
(check-sat)
(pop)

(echo "05 A used percent of one stays one percent")
(push)
(assert (and (= used 1) (distinct capped 1)))
(check-sat)
(pop)

(echo "06 A day measured as a 5-hour window loses the halfway point")
(push)
(assert (and (= minutes 1440) (= reset (+ now 43200000)) (= (* 2 (elapsed now)) span) (< now (- reset 18000000))))
(check-sat)
(get-value (now reset span (elapsed now)))
(pop)

(echo "07 Weekly usage and elapsed progress are independent")
(push)
(assert (and (= minutes 10080) (= used 18) (= (* 100 (elapsed now)) (* 60 span))))
(check-sat)
(get-value (now reset capped (elapsed now) span))
(pop)
