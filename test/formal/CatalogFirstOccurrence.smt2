
; For one identifier in one stable, dense list of plain model records.
; Positive integers denote row identity; 0 means no match. The same induction
; applies to the case-folded policy keys in their Object.keys traversal order.
; Map operations are assumed exact on string keys. No cross-call cache is used.
(set-logic QF_LIA)
(declare-const seen Int)
(declare-const row Int)
(declare-const matched Bool)
(assert (and (>= seen 0) (> row 0)))
(define-fun reference ((prev Int) (hit Bool) (next Int)) Int
  (ite (> prev 0) prev (ite hit next 0)))
(define-fun append ((prev Int) (hit Bool) (next Int)) Int
  (ite (and hit (= prev 0)) next prev))
(define-fun overwrite ((prev Int) (hit Bool) (next Int)) Int
  (ite hit next prev))

(echo "01 Base: empty state and no matching row keep the absence sentinel")
(push)
(assert (distinct (append 0 false row) 0))
(check-sat)
(pop)

(echo "02 Step: inserting an unseen key implements first-match search")
(push)
(assert (distinct (append seen matched row) (reference seen matched row)))
(check-sat)
(pop)

(echo "03 Step preserves the nonnegative state invariant")
(push)
(assert (< (append seen matched row) 0))
(check-sat)
(pop)

(echo "04 No later row with the same id can replace the selected entry")
(push)
(assert (and (> seen 0) (distinct seen (append seen true row))))
(check-sat)
(pop)

(echo "05 An absent first entry cannot be confused with a found row")
(push)
(assert (and (= seen 0) matched (= (append seen matched row) 0)))
(check-sat)
(pop)

(echo "06 A last-wins index switches from a hidden first row to a visible second one")
(push)
(assert (and (= seen 1) (= row 2) matched (distinct (overwrite seen matched row) (append seen matched row))))
(check-sat)
(get-value (seen row (overwrite seen matched row) (append seen matched row)))
(pop)

(echo "07 Carrying the old index across a rewrite can return a removed record")
(push)
(assert (and (= seen 1) (not matched) (distinct (append seen matched row) (append 0 matched row))))
(check-sat)
(get-value (seen matched (append seen matched row) (append 0 matched row)))
(pop)
