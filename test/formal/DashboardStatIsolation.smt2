; Projection of one dashboard field when all three asynchronous methods exist.
; Modes: 0=success, 1=null, 2=synchronous throw, 3=promise rejection.
; A nonnegative payload represents an available statistics object, -1 is null.
; For billing this models requestLog.billingStatsAsync, not the legacy repo path.
(set-logic QF_LIA)
(declare-const mode Int)
(declare-const value Int)
(declare-const sibling Int)
(declare-const alternate Int)
(declare-const present Bool)
(assert (and (<= 0 mode) (<= mode 3) (>= value 0) (<= 0 sibling) (<= sibling 3)
             (<= 0 alternate) (<= alternate 3)))
(define-fun failed ((m Int)) Bool (or (= m 2) (= m 3)))
(define-fun result ((m Int)) Int (ite (failed m) (- 1) (ite (= m 1) (- 1) value)))
(define-fun syncCalls () Int (ite present 0 1))
(define-fun legacyCalls () Int (ite (and present (not (failed mode))) 0 1))
; A response is a tuple, so projecting field A must be independent of B.
(define-fun fieldA ((a Int) (b Int)) Int (result a))
(define-fun allOrNothingA ((a Int) (b Int)) Int (ite (failed b) (- 1) (result a)))

(echo "01 Every throw, rejection and empty result maps to null in the failed field")
(push)
(assert (and (> mode 0) (distinct (result mode) (- 1))))
(check-sat)
(pop)

(echo "02 A successful result survives a sibling failure")
(push)
(assert (and (= mode 0) (failed sibling) (distinct (fieldA mode sibling) value)))
(check-sat)
(pop)

(echo "03 Changing only a sibling cannot change the selected field")
(push)
(assert (distinct (fieldA mode sibling) (fieldA mode alternate)))
(check-sat)
(pop)

(echo "04 No async failure retries a synchronous read")
(push)
(assert (and present (failed mode) (> syncCalls 0)))
(check-sat)
(pop)

(echo "05 The former exception fallthrough could synchronously repeat an async read")
(push)
(assert (and present (= mode 2) (> legacyCalls syncCalls)))
(check-sat)
(get-value (mode legacyCalls syncCalls))
(pop)

(echo "06 Dropping the whole response on one rejection loses a good sibling")
(push)
(assert (and (= sibling 3) (distinct (allOrNothingA mode sibling) (fieldA mode sibling))))
(check-sat)
(get-value (mode value sibling))
(pop)
