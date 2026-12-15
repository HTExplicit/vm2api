; One arbitrary column of one historical record. The original SQL uses
; two unconditional UPDATE statements. Slots have three browser-only
; fields, accounts have two. Business data use other column numbers.
; 0 means NULL and positive integers identify non-null values.
; Triggers, concurrent writers, physical storage and encryption are outside
; this relational projection. A second reset is safe only before new data.
(set-logic QF_LIA)
(declare-const table Int)
(declare-const column Int)
(declare-const original Int)
(declare-const newState Int)
(assert (and (>= table 0) (>= column 1) (>= original 0) (> newState 0)))
(define-fun profile () Bool (= table 1))
(define-fun account () Bool (= table 2))
(define-fun retired () Bool (or (and profile (<= column 3)) (and account (<= column 2))))
(define-fun clearProfile ((v Int)) Int (ite (and profile (<= column 3)) 0 v))
(define-fun clearAccount ((v Int)) Int (ite (and account (<= column 2)) 0 v))
(define-fun reset ((v Int)) Int (clearAccount (clearProfile v)))

(echo "01 Every retired browser field becomes NULL")
(push)
(assert (and retired (distinct (reset original) 0)))
(check-sat)
(pop)

(echo "02 Unrelated records and business columns are unchanged")
(push)
(assert (and (not retired) (distinct (reset original) original)))
(check-sat)
(pop)

(echo "03 The two table updates commute")
(push)
(assert (distinct (reset original) (clearProfile (clearAccount original))))
(check-sat)
(pop)

(echo "04 Applying the reset twice without intervening writes is idempotent")
(push)
(assert (distinct (reset original) (reset (reset original))))
(check-sat)
(pop)

(echo "05 Clearing an entire account row would lose the next business field")
(push)
(assert (and account (= column 3) (> original 0) (distinct (reset original) 0)))
(check-sat)
(get-value (table column original (reset original)))
(pop)

(echo "06 Running the historical reset after saving fresh browser data can erase it")
(push)
(assert (and profile (= column 2) (distinct (reset newState) newState)))
(check-sat)
(get-value (table column newState (reset newState)))
(pop)
