; Serialize a precomputed rejection. Clock arithmetic concerns integer
; millisecond differences in the exact range. Missing and NaN deadlines map
; to absent. Side effects of the actual function are tested differentially.
(set-logic QF_LIA)
(declare-const wait Int)
(declare-const has-deadline Bool)
(declare-const sent Bool)
(declare-const setter Bool)
(declare-const resting Bool)
(declare-const full Bool)
(declare-const tier Bool)
(declare-const reason Int)
; 1 persistent catalog offline, 2 persistent model unavailable,
; 3 SIWC catalog offline, 4 model disabled, 0 other.
(assert (and (>= reason 0) (<= reason 4) (not (and full resting))))
(define-fun persistent () Bool (or (= reason 1) (= reason 2)))
(define-fun siwc () Bool (or tier (= reason 3) (= reason 4)))
(define-fun catalog () Bool (or persistent siwc))
(define-fun via-siwc () Bool (and catalog (not persistent)))
(define-fun old-status () Int
  (ite persistent (ite (= reason 1) 503 400) (ite siwc (ite (= reason 3) 503 400) 0)))
(define-fun new-status () Int (ite catalog (ite (or (= reason 1) (= reason 3)) 503 400) 0))
(define-fun retry () Bool (and (not catalog) (or full resting)))
(define-fun emit () Bool (and retry setter (not sent)))
(define-fun seconds () Int (ite (and has-deadline (> wait 0)) (div (+ wait 999) 1000) 1))
(define-fun old-full () Int
  (ite (and has-deadline (> wait 0)) (+ 1 (div (- wait 1) 1000)) 1))

(echo "01 Combining catalog replies preserves the original HTTP status")
(push)
(assert (distinct new-status old-status))
(check-sat)
(pop)

(echo "02 Persistent errors take precedence over a competing tier flag")
(push)
(assert (and persistent via-siwc))
(check-sat)
(pop)

(echo "03 A tier or SIWC error with no persistent error is logged as SIWC")
(push)
(assert (and siwc (not persistent) (not via-siwc)))
(check-sat)
(pop)

(echo "04 Only a retryable reply with unsent headers and a setter may write")
(push)
(assert (and emit (or sent (not setter) catalog (not (or full resting)))))
(check-sat)
(pop)

(echo "05 Every retry advice is at least one second")
(push)
(assert (and emit (< seconds 1)))
(check-sat)
(pop)

(echo "06 A valid future deadline is never rounded down")
(push)
(assert (and emit has-deadline (> wait 0) (< (* seconds 1000) wait)))
(check-sat)
(pop)

(echo "07 A valid future deadline is rounded up by less than one second")
(push)
(assert (and emit has-deadline (> wait 0) (>= (- (* seconds 1000) wait) 1000)))
(check-sat)
(pop)

(echo "08 Both full-pool formulas give the same advertised wait")
(push)
(assert (and emit full (distinct seconds old-full)))
(check-sat)
(pop)

(echo "09 Tier-first routing can relabel a persistent error")
(push)
(assert (and (= reason 1) tier siwc (not via-siwc)))
(check-sat)
(get-value (reason tier siwc via-siwc))
(pop)

(echo "10 Truncating a partial second permits an early retry")
(push)
(assert (and emit has-deadline (= wait 1001) (< (div wait 1000) seconds)))
(check-sat)
(get-value (wait seconds))
(pop)
