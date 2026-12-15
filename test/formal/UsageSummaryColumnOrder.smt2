; Two writers may bind the same named columns in different orders. Cell values
; stand for the result of the appropriate driver's conversion of one field. Actual
; null, byte, JSON and timestamp conversions are checked by the repository tests.
(set-logic QF_AUFLIA)
(declare-const old-column (Array Int Int))
(declare-const new-column (Array Int Int))
(declare-const cells (Array Int Int))
(declare-const i Int)
(declare-const j Int)
(declare-const n Int)
(assert (and (<= 0 i) (< i n) (<= 0 j) (< j n)))
(define-fun old-value ((pos Int)) Int (select cells (select old-column pos)))
(define-fun new-value ((pos Int)) Int (select cells (select new-column pos)))

(echo "01 UNSAT distinct binding positions for the same named column change the stored converted cell")
(push)(assert (= (select old-column i) (select new-column j)))
(assert (distinct (old-value i) (new-value j)))(check-sat)(pop)
(echo "02 UNSAT changing another logical field changes the selected column under a preselected reader")
(push)(assert (distinct (select new-column i) (select new-column j)))
(assert (distinct (select (store cells (select new-column j) 99) (select new-column i)) (new-value i)))
(check-sat)(pop)
(echo "03 UNSAT replacing one cell changes its value differently under corresponding old and new bindings")
(push)(assert (= (select old-column i) (select new-column j)))
(assert (distinct (select (store cells (select old-column i) 17) (select new-column j)) 17))(check-sat)(pop)
(echo "04 SAT comparing raw argument arrays by position can report a difference for the same stored row")
(push)(assert (= n 2))(assert (= i 0))(assert (= j 1))
(assert (= (select old-column i) 0))(assert (= (select old-column j) 1))
(assert (= (select new-column i) 1))(assert (= (select new-column j) 0))
(assert (distinct (old-value i) (new-value i)))(check-sat)(get-value ((old-value i) (new-value i) (new-value j)))(pop)
(echo "05 SAT reading a volatile SQLite field twice can bind a different observation")
(push)(assert (= i 0))(assert (= j 1))(assert (distinct (select cells i) (select cells j)))
(check-sat)(get-value ((select cells i) (select cells j)))(pop)

; A getter may depend on earlier observations. Induction over the legacy read
; order: agree on the observer state and on a named cell before the step.
; Observe the same column in both traces and write it into that column's
; destination slot. Agreement is preserved for the cell and the next state.
(declare-const left-state Int)(declare-const right-state Int)
(declare-const left-row (Array Int Int))(declare-const right-row (Array Int Int))
(declare-fun observe (Int Int) Int)(declare-fun advance (Int Int) Int)
(declare-const field Int)(declare-const query Int)
(declare-fun left-slot (Int) Int)(declare-fun right-slot (Int) Int)
(push)
(assert (= left-state right-state))
(assert (= (= (left-slot field) (left-slot query)) (= field query)))
(assert (= (= (right-slot field) (right-slot query)) (= field query)))
(assert (= (select left-row (left-slot query)) (select right-row (right-slot query))))
(assert (or (distinct (advance left-state field) (advance right-state field))
  (distinct (select (store left-row (left-slot field) (observe left-state field)) (left-slot query))
            (select (store right-row (right-slot field) (observe right-state field)) (right-slot query)))))
(check-sat)(pop)

; With the same two column names and output layout, visiting the workspace
; getter before the source getter can still store a different value.
(push)(assert (distinct field query))
(assert (distinct (observe left-state query) (observe (advance left-state field) query)))
(check-sat)(pop)
