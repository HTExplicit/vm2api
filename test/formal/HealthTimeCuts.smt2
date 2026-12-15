; Local proof for a sorted vector of UTC cuts in whole microseconds.
; a is the start of the selected slot. Its successor is b, except for
; the final interval where the first unrepresentable included time is end+1.
; One-step proof applies by induction to any positive number of slots.
; Assumes PostgreSQL width_bucket on a sorted list and canonical UTC inputs
; with at most six fractional digits. Parsing, time zones and floating
; conversions at the interface are checked separately with real databases.
(set-logic QF_LIA)
(declare-const start Int)
(declare-const a Int)
(declare-const step Int)
(declare-const end Int)
(declare-const t Int)
(assert (and (<= start a) (> step 0) (<= (+ a step) end)))
(define-fun b () Int (+ a step))
(define-fun final () Bool (= b end))
(define-fun high () Int (ite final (+ end 1) b))
(define-fun selected () Bool (and (<= a t) (< t high)))
(define-fun intended () Bool (and (<= a t) (or (< t b) (and final (= t end)))))
(define-fun following () Bool (and (not final) (>= t b) (<= t end)))
(define-fun sameSecond () Bool (and (<= (div start 1000000) (div t 1000000))
                                   (<= (div t 1000000) (div end 1000000))))

(echo "01 the next cut is strictly greater than this one")
(push)
(assert (<= high a))
(check-sat)
(pop)

(echo "02 the chosen slot agrees with the half-open interval and final exception")
(push)
(assert (distinct selected intended))
(check-sat)
(pop)

(echo "03 adjacent buckets cannot double count an instant")
(push)
(assert (and selected following))
(check-sat)
(pop)

(echo "04 a nonfinal right edge belongs to the next bucket")
(push)
(assert (and (not final) (= t b) (not following)))
(check-sat)
(pop)

(echo "05 an in-range instant cannot be pruned by the whole-second filter")
(push)
(assert (and (<= start t) (<= t end) (not sameSecond)))
(check-sat)
(pop)

(echo "06 exactly the end remains in the final slot")
(push)
(assert (and final (= t end) (not selected)))
(check-sat)
(pop)

(echo "07 one microsecond after the end never qualifies")
(push)
(assert (and (= t (+ end 1)) selected))
(check-sat)
(pop)

(echo "08 dropping the final extra microsecond loses a valid instant")
(push)
(assert (and final (= t end) selected (not (< t b))))
(check-sat)
(get-value (start a step b end t high))
(pop)

(echo "09 round-to-nearest milliseconds can promote an instant into the next slot")
(push)
(assert (and (= step 60000000) (= a 0) (= end 120000000) (= t (- b 1)) selected (>= (* 1000 (div (+ t 500) 1000)) b)))
(check-sat)
(get-value (a b t selected))
(pop)

(echo "10 the whole-second index alone admits a value just past the end")
(push)
(assert (and (= start 0) (= end 60000000) (= t (+ end 1)) sameSecond (not selected)))
(check-sat)
(get-value (start end t sameSecond))
(pop)
