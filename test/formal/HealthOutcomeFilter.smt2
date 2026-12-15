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


; State 1 also includes verified and the empty string. Only that subset
; and NULL qualify for the inexpensive success branch.
(declare-const verifiedOrEmpty Bool)
(assert (=> verifiedOrEmpty (= state 1)))
(define-fun clean () Bool (and hasStatus (< status 400) (< code 2) (or (= state 0) verifiedOrEmpty)))
(define-fun retain () Bool (or (not (= state 4)) (and hasStatus (>= status 400)) (>= code 2)))
(define-fun ok () Bool (and retain (or clean slaSuccess)))
(define-fun err () Bool (and retain (not clean) slaError))

(echo "01 the early exclusion is neutral under three-valued classification")
(push)
(assert (and (not retain) (or slaSuccess slaError)))
(check-sat)
(pop)

(echo "02 a clean response must be successful and cannot be an SLA failure")
(push)
(assert (and clean (or (not slaSuccess) slaError)))
(check-sat)
(pop)

(echo "03 the optimized count accepts every and only successful request")
(push)
(assert (distinct ok slaSuccess))
(check-sat)
(pop)

(echo "04 the optimized error count agrees on every class")
(push)
(assert (distinct err slaError))
(check-sat)
(pop)

(echo "05 a failure with no HTTP status can survive the prewarm guard")
(push)
(assert (and (not hasStatus) (= state 4) err))
(check-sat)
(get-value (status hasStatus code state err))
(pop)

(echo "06 excluding every prewarm would drop a successful exemption")
(push)
(assert (and (= state 4) hasStatus (= status 429) ok))
(check-sat)
(get-value (status code state ok))
(pop)

(echo "07 treating missing status as a clean 200 would create a success")
(push)
(assert (and (not hasStatus) (= code 0) (= state 0) (not ok) (not err)))
(check-sat)
(get-value (hasStatus code state ok err))
(pop)
