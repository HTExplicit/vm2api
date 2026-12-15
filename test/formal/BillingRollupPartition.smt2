; Quantities are integer tokens or exact integer units of the reported currency.
; Two groups model a split by credential identity within one billing slot.
(set-logic QF_LIA)
(define-fun positive ((x Int)) Int (ite (> x 0) x 0))
(declare-const a Int)
(declare-const b Int)
(declare-const c Int)
(echo "Regrouping signed daily subtotals preserves the sum")
(push)(assert (distinct (+ (+ a b) c) (+ a (+ b c))))(check-sat)(pop)
(echo "Clamping each identity subtotal can lose an adjustment")
(push)(assert (and (< a 0) (> b 0) (> (+ a b) 0)
                   (distinct (+ (positive a) (positive b)) (+ a b))))
(check-sat)(get-value (a b))(pop)
(echo "Aligned windows can merge already row-clamped partitions in any order")
(push)(assert (distinct (+ (+ (positive a) (positive b)) (positive c))
                       (+ (positive b) (+ (positive c) (positive a)))))(check-sat)(pop)
; For one complete hour, old is the historical counted quantity. extra is the
; previously missed quantity. A flagged hour is read from raw rows, a clean
; hour can use the persisted group. A flagged hour may have zero extra for
; this account. The SQL test independently checks which rows get flagged.
(declare-const old Int)
(declare-const extra Int)
(declare-const flagged Bool)
(assert (and (>= old 0) (>= extra 0) (=> (not flagged) (= extra 0))))
(define-fun raw () Int (+ old extra))
(echo "Selecting exactly one source per hour agrees with a raw read")
(push)(assert (distinct (+ (ite flagged raw 0) (ite flagged 0 old)) raw))(check-sat)(pop)
(echo "Adding raw data without excluding the old hour can double count")
(push)(assert (and flagged (> extra 0) (distinct (+ old raw) raw)))
(check-sat)(get-value (old extra))(pop)
(echo "Trusting the old flag can undercount even with a current watermark")
(push)(assert (and flagged (> extra 0) (< old raw)))
(check-sat)(get-value (old extra))(pop)
