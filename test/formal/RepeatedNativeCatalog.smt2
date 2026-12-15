
; For a nonempty all-native candidate list, each route contributes the same
; immutable base metadata. API fallback is appended once if present. The
; persistent source search still visits the original candidate sequence.
; Boolean capability intersection, visibility union and one tier's label
; overwrite are modeled independently. No claim about mixed account metadata.
(set-logic QF_LIA)
(declare-const base Bool)
(declare-const advertised Bool)
(declare-const api Bool)
(declare-const extra Bool)
(declare-const hasLabel Bool)
(declare-const baseLabel Int)
(declare-const otherLabel Int)
(declare-const original Int)
(declare-const first Int)
(declare-const second Int)
(define-fun intersect ((a Bool)) Bool (and a (or (not api) extra)))
(define-fun visible ((a Bool)) Bool (or a (and api extra)))
(define-fun put ((a Int)) Int (ite hasLabel baseLabel a))
(define-fun pick ((old Int) (next Int)) Int (ite (> old 0) old next))

(echo "01 Repeated native input capability is idempotent including the optional API route")
(push)
(assert (distinct (intersect base) (intersect (and base base))))
(check-sat)
(pop)

(echo "02 Repeated native visibility is idempotent with or without the API route")
(push)
(assert (distinct (visible advertised) (visible (or advertised advertised))))
(check-sat)
(pop)

(echo "03 Induction: replaying a native tier after itself preserves its final label")
(push)
(assert (distinct (put original) (put (put original))))
(check-sat)
(pop)

(echo "04 An already chosen persistent source is not changed by later metadata")
(push)
(assert (and (> first 0) (distinct first (pick first second))))
(check-sat)
(pop)

(echo "05 An intervening distinct label makes dropping the last native route incorrect")
(push)
(assert (and hasLabel (distinct baseLabel otherLabel) (distinct (put otherLabel) otherLabel)))
(check-sat)
(get-value (baseLabel otherLabel (put otherLabel)))
(pop)

(echo "06 Collapsing the persistent search can drop the only eligible source")
(push)
(assert (and (= first 0) (> second 0) (distinct first (pick first second))))
(check-sat)
(get-value (first second (pick first second)))
(pop)
