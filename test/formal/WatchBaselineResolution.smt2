; One full watch pass after an initial reconciliation. The local
; watcher compares whole milliseconds for ordinary slots. PostgreSQL
; applies a strict newer-than test in the statement. Active pointers are
; compared by value and may change at equal timestamps. A successful
; flush and no intervening writer are assumed; the clock and bytes may
; be changed independently by external editors.
(set-logic QF_LIA)
(declare-const initialNs Int)
(declare-const currentNs Int)
(declare-const databaseMs Int)
(declare-const oldValue Int)
(declare-const newValue Int)
(assert (and (>= initialNs 1000000) (>= currentNs 1000000) (>= databaseMs 0)))
(define-fun before () Int (div initialNs 1000000))
(define-fun after () Int (div currentNs 1000000))
(define-fun accepted () Bool (and (> after before) (> after databaseMs)))
(define-fun slot () Int (ite accepted newValue oldValue))
(define-fun activeChange () Bool (not (= oldValue newValue)))
(define-fun pointer () Int (ite activeChange newValue oldValue))

(echo "01 Replayed creation events are ignored by the seeded watcher")
(push)
(assert (and (= initialNs currentNs) accepted))
(check-sat)
(pop)

(echo "02 A newer or same-time committed row cannot be overwritten")
(push)
(assert (and (>= databaseMs after) (not (= slot oldValue))))
(check-sat)
(pop)

(echo "03 Newer-than-both applies the observed content")
(push)
(assert (and (> after before) (> after databaseMs) (not (= slot newValue))))
(check-sat)
(pop)

(echo "04 An active pointer follows changed content even on a timestamp tie")
(push)
(assert (and (= before after) (not (= pointer newValue))))
(check-sat)
(pop)

(echo "05 Distinct bytes within one millisecond can remain invisible for a slot")
(push)
(assert (and (< initialNs currentNs) (= before after) (= databaseMs before) (not (= slot newValue))))
(check-sat)
(get-value (initialNs currentNs before after oldValue newValue slot))
(pop)

(echo "06 A preserved timestamp refutes detection of all external edits")
(push)
(assert (and (= initialNs currentNs) (= databaseMs before) (not (= slot newValue)) (= pointer newValue)))
(check-sat)
(get-value (initialNs currentNs oldValue newValue slot pointer))
(pop)
