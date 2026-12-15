; A complete comparison partition for the predicates on canonical log rows.
; Truth is -1 (FALSE), 0 (UNKNOWN), 1 (TRUE). CASE/WHERE accepts 1 only.
; code: null, empty, ignored cancellation, other SLA exception, other error.
; state: null, other, cancelled, terminal failure, prewarm.
; Policy exceptions include every ignored cancellation code.
(set-logic QF_LIA)
(declare-const hasStatus Bool)
(declare-const status Int)
(declare-const code Int)
(declare-const state Int)
(assert (and (<= 0 code) (<= code 4) (<= 0 state) (<= state 4)))
(define-fun truth ((b Bool)) Int (ite b 1 (- 1)))
(define-fun both ((x Int) (y Int)) Int (ite (< x y) x y))
(define-fun either ((x Int) (y Int)) Int (ite (> x y) x y))
(define-fun coalesceFalse ((x Int)) Int (ite (= x 0) (- 1) x))
(define-fun before400 () Int (ite hasStatus (truth (< status 400)) 0))
(define-fun is499 () Int (ite hasStatus (truth (= status 499)) 0))
(define-fun is429 () Int (ite hasStatus (truth (= status 429)) 0))
(define-fun cancel () Int
  (both (either (truth (not hasStatus)) (either before400 is499))
        (either (ite (= state 0) 0 (truth (= state 2))) (ite (= code 0) 0 (truth (= code 2))))))
(define-fun failure () Int
  (both (- (coalesceFalse cancel))
    (either (- before400) (either (truth (>= code 2)) (ite (= state 0) 0 (truth (= state 3)))))))
(define-fun success () Int
  (both before400 (both (truth (distinct state 4)) (- (coalesceFalse failure)))))
(define-fun exceptCode () Int (truth (or (= code 2) (= code 3))))
(define-fun oldExempt () Int (either is429 exceptCode))
(define-fun exempt () Int (either (coalesceFalse is429) exceptCode))
(define-fun oldError () Bool (= (both failure (- oldExempt)) 1))
(define-fun slaError () Bool (= (both failure (- exempt)) 1))
(define-fun slaSuccess () Bool (= (either success exempt) 1))
; Independent binary policy over the equivalence classes.
(define-fun ignored () Bool
  (and (or (not hasStatus) (< status 400) (= status 499)) (or (= code 2) (= state 2))))
(define-fun expectsError () Bool
  (and (not ignored) (or (and hasStatus (>= status 400)) (> code 1) (= state 3))))
(define-fun expectsSuccess () Bool
  (and hasStatus (< status 400) (not expectsError) (distinct state 4)))
(define-fun waived () Bool (or (and hasStatus (= status 429)) (= code 2) (= code 3)))

(echo "01 ordinary errors match the binary policy")
(push)
(assert (distinct (= failure 1) expectsError))
(check-sat)
(pop)

(echo "02 ordinary successes match the binary policy")
(push)
(assert (distinct (= success 1) expectsSuccess))
(check-sat)
(pop)

(echo "03 SLA errors count every non-exempt failure")
(push)
(assert (distinct slaError (and expectsError (not waived))))
(check-sat)
(pop)

(echo "04 SLA successes match the binary policy")
(push)
(assert (distinct slaSuccess (or expectsSuccess waived)))
(check-sat)
(pop)

(echo "05 success and failure are disjoint")
(push)
(assert (or (and slaSuccess slaError) (and (= success 1) (= failure 1))))
(check-sat)
(pop)

(echo "06 no change for present HTTP statuses")
(push)
(assert (and hasStatus (distinct oldError slaError)))
(check-sat)
(pop)

(echo "07 no legitimate failure was removed")
(push)
(assert (and oldError (not slaError)))
(check-sat)
(pop)

(echo "08 exact newly classified set")
(push)
(assert (distinct (and slaError (not oldError)) (and (not hasStatus) expectsError (not waived))))
(check-sat)
(pop)

(echo "09 prior null status loses a transport error")
(push)
(assert (and (not hasStatus) (= code 4) (= state 0) (not oldError) slaError))
(check-sat)
(get-value (hasStatus code state oldExempt exempt failure oldError slaError))
(pop)

(echo "10 prior null status loses a terminal failure")
(push)
(assert (and (not hasStatus) (= code 0) (= state 3) (not oldError) slaError))
(check-sat)
(get-value (hasStatus code state oldExempt exempt failure oldError slaError))
(pop)

(echo "11 an empty row has no outcome")
(push)
(assert (and (not hasStatus) (= code 0) (= state 0) (not slaError) (not slaSuccess)))
(check-sat)
(get-value (hasStatus code state slaError slaSuccess))
(pop)

(echo "12 cancellation is exempt even without headers")
(push)
(assert (and (= code 2) (or slaError (not slaSuccess))))
(check-sat)
(pop)

(echo "13 non-cancellation HTTP failure can still be waived")
(push)
(assert (and hasStatus (= status 429) (= code 1) (= failure 1) (not slaError) slaSuccess))
(check-sat)
(get-value (hasStatus status code state failure slaSuccess))
(pop)

(echo "14 a prewarm is not an ordinary success")
(push)
(assert (and (= state 4) (= success 1)))
(check-sat)
(pop)

(echo "15 every neutral row lies in the sparse lookup")
(push)
(assert (and (not slaError) (not slaSuccess) hasStatus (distinct state 4) (not (and (= status 499) (= state 2)))))
(check-sat)
(pop)

(echo "16 an ignored cancellation with no code and status 499 can be neutral")
(push)
(assert (and hasStatus (= status 499) (= code 0) (= state 2) (not slaError) (not slaSuccess)))
(check-sat)
(get-value (status code state slaError slaSuccess))
(pop)
