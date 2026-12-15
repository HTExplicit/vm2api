; A closed-loop measurement with requests drained at the final boundary.
; One occupied client cannot overlap two of its own requests. 'floorMs'
; measures the part of each request that cannot be removed by local work.
; All values are real numbers, no rounded baseline cutoff is assumed.
(set-logic QF_NRA)
(declare-const requests Real)
(declare-const clients Real)
(declare-const wallMs Real)
(declare-const floorMs Real)
(declare-const workMs Real)
(declare-const baseline Real)
(declare-const speedup Real)
(assert (and (> requests 0) (> clients 0) (> wallMs 0) (> floorMs 0)
             (> baseline 0) (> speedup 0)))
(assert (>= workMs (* requests floorMs)))
(assert (<= workMs (* clients wallMs)))
; An achieved ratio means at least speedup * baseline requests per second.
(define-fun achieved () Bool (>= (* 1000 requests) (* speedup baseline wallMs)))
(define-fun feasible () Bool (<= (* speedup baseline floorMs) (* 1000 clients)))

(echo "01 A measured ratio cannot exceed the service ceiling")
(push)
(assert (and achieved (not feasible)))
(check-sat)
(pop)

(echo "02 At 100x the service floor must be at most 10 times clients divided by baseline")
(push)
(assert (and (= speedup 100) achieved (> (* baseline floorMs) (* 10 clients))))
(check-sat)
(pop)

(echo "03 Equality is possible with fully occupied clients")
(push)
(assert (and (= requests 100) (= clients 50) (= baseline 2.5) (= floorMs 200) (= speedup 100) achieved))
(check-sat)
(get-value (wallMs workMs clients requests floorMs baseline speedup))
(pop)

(echo "04 A slower release can be below 70 requests per second and still rule out the goal")
(push)
(assert (and (= requests 100) (= clients 50) (< baseline 70) (> baseline 60) (= floorMs 200) (= speedup 100) (not feasible)))
(check-sat)
(get-value (baseline clients floorMs speedup feasible))
(pop)

(echo "05 If the wait assumption changes the target can become feasible")
(push)
(assert (and (= requests 100) (= clients 50) (= baseline 70) (= speedup 100) achieved))
(check-sat)
(get-value (floorMs wallMs workMs speedup baseline))
(pop)
