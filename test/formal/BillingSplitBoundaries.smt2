; For an arbitrary integer timestamp, one hour is 3600000 milliseconds.
; A split is necessary only for strictly interior resets in sealed, retained
; hours. The old algorithm inserted each hour into a Set, including repeats.
; The new algorithm first deduplicates instants, then inserts the hours.
(set-logic QF_LIA)
(declare-const t Int)
(declare-const u Int)
(declare-const h Int)
(declare-const lower Int)
(declare-const upper Int)
(declare-const seen-hour Bool)
(declare-const seen-time Bool)
(declare-const account Int)
(declare-const other-account Int)
(define-fun start ((x Int)) Int (* 3600000 (div x 3600000)))
(define-fun include ((x Int)) Bool
  (and (distinct x (start x)) (<= lower (start x)) (< (start x) upper) (= h (start x))))
; Inductive hypothesis for the hour under consideration. A previously visited
; eligible instant has already selected this hour. Empty input satisfies it.
(assert (=> (and seen-time (include t)) seen-hour))
(define-fun old () Bool (or seen-hour (include t)))
(define-fun fresh () Bool (or seen-hour (and (not seen-time) (include t))))

(echo "01 A single insertion preserves membership for any candidate hour")
(push)
(assert (distinct old fresh))
(check-sat)
(pop)

(echo "02 The visited-instant invariant survives the next step")
(push)
(assert (and (include t) (not fresh)))
(check-sat)
(pop)

(echo "03 The UTC bucket start is never after the timestamp")
(push)
(assert (> (start t) t))
(check-sat)
(pop)

(echo "04 The timestamp is before the next bucket, even before the epoch")
(push)
(assert (>= t (+ (start t) 3600000)))
(check-sat)
(pop)

(echo "05 An aligned reset needs no partial hour")
(push)
(assert (and (= (mod t 3600000) 0) (include t)))
(check-sat)
(pop)

(echo "06 A pruned or unsealed hour is never selected")
(push)
(assert (and (or (< h lower) (>= h upper)) (include t)))
(check-sat)
(pop)

(echo "07 Equal instants at distinct accounts cannot justify dropping an account rule")
(push)
(assert (and (= t u) (= t 1000) (= account 1) (= other-account 2) (distinct account other-account)))
(check-sat)
(get-value (t u account other-account))
(pop)

(echo "08 Deduplicating hours before testing alignment can miss an interior reset")
(push)
(assert (and (= t 0) (= u 1) (= lower 0) (= upper 3600000) (= h 0) (= (start t) (start u)) (not (include t)) (include u)))
(check-sat)
(get-value (t u h (include t) (include u)))
(pop)
