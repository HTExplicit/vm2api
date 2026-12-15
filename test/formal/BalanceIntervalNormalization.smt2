
; openai-api/config.mjs. The flag encodes Number.isInteger for a supplied
; own interval field. Shape validation of the containing object is separate.
(set-logic QF_LIA)
(declare-const minutes Int)
(declare-const integer Bool)
(define-fun allowed ((i Bool) (x Int)) Bool (and i (<= 0 x) (<= x 1440)))
(define-fun normalize ((i Bool) (x Int)) Int (ite (allowed i x) x 10))
(define-fun value () Int (normalize integer minutes))
(define-fun reject () Bool (or (not integer) (< minutes 0) (> minutes 1440)))

(echo "01 Reading always yields a valid whole minute interval")
(push)
(assert (not (allowed true value)))
(check-sat)
(pop)

(echo "02 Reading twice is idempotent")
(push)
(assert (distinct (normalize true value) value))
(check-sat)
(pop)

(echo "03 An explicit valid field and validator rejection are complementary")
(push)
(assert (= (allowed integer minutes) reject))
(check-sat)
(pop)

(echo "04 Only a deliberate valid zero selects manual operation")
(push)
(assert (distinct (= value 0) (and integer (= minutes 0))))
(check-sat)
(pop)

(echo "05 One day remains one day")
(push)
(assert (and integer (= minutes 1440) (distinct value 1440)))
(check-sat)
(pop)

(echo "06 Clamping a negative value to zero would silently disable automatic updates")
(push)
(assert (and integer (= minutes (- 1)) (distinct value 0)))
(check-sat)
(get-value (minutes value reject))
(pop)

(echo "07 Matching the fallback does not imply the supplied field passed validation")
(push)
(assert (and (= minutes 1441) integer (= value 10) reject))
(check-sat)
(get-value (minutes value reject))
(pop)
