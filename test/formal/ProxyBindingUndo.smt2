
; One synchronous operation. Files are distinct slots in publication order;
; bytes are abstract values with exact equality. -1 denotes a removed file.
; Analyze an arbitrary offset in an arbitrarily long batch. A failed write
; leaves that slot unchanged. A prior write is undone only when its later
; comparison sees the bytes owned by this batch. Assumes no write in the
; last compare/rename gap. This model does not cover crashes or an async
; database failure after the pool save has been requested.
(set-logic QF_LIA)
(declare-const count Int)
(declare-const done Int)
(declare-const i Int)
(declare-const before Int)
(declare-const ours Int)
(declare-const current Int)
(declare-const restoreWorks Bool)
(declare-const oldPool Int)
(declare-const newPool Int)
(assert (and (> count 0) (<= 0 done) (<= done count) (<= 0 i) (< i count)))
(assert (and (>= before 0) (>= ours 0) (>= current -1)))
(define-fun complete () Bool (= done count))
(define-fun inPrefix () Bool (< i done))
(define-fun undo () Bool (and (not complete) inPrefix))
(define-fun owned () Bool (= current ours))
(define-fun conflict () Bool (and undo (or (not owned) (not restoreWorks))))
(define-fun stable () Bool (= current (ite inPrefix ours before)))
(define-fun finalFile () Int (ite (and undo owned restoreWorks) before current))
(define-fun finalPool () Int (ite complete newPool oldPool))

(echo "01 Every stable position is original after a successful compensation")
(push)
(assert (and (not complete) stable restoreWorks (distinct finalFile before)))
(check-sat)
(pop)

(echo "02 A failed operation never commits the tentative pool state")
(push)
(assert (and (not complete) (distinct finalPool oldPool)))
(check-sat)
(pop)

(echo "03 The unwritten suffix is never modified by undo")
(push)
(assert (and (not inPrefix) (distinct finalFile current)))
(check-sat)
(pop)

(echo "04 A later edit or deletion survives compensation and raises a conflict")
(push)
(assert (and undo (not owned) (or (not conflict) (distinct finalFile current))))
(check-sat)
(pop)

(echo "05 A completed batch does not compensate any of its slots")
(push)
(assert (and complete (or undo (distinct finalFile current) (distinct finalPool newPool))))
(check-sat)
(pop)

(echo "06 A failed compensation of an owned file is explicitly reported")
(push)
(assert (and undo owned (not restoreWorks) (not conflict)))
(check-sat)
(pop)

(echo "07 Without undo a failed later slot leaves an earlier file changed")
(push)
(assert (and undo stable restoreWorks (distinct current before)))
(check-sat)
(get-value (count done i before ours current finalFile))
(pop)

(echo "08 An unconditional undo can recreate a deleted file")
(push)
(assert (and undo (= current -1) restoreWorks))
(check-sat)
(get-value (count done i before ours current finalFile conflict))
(pop)

(echo "09 A storage failure during undo can still leave divergent state")
(push)
(assert (and undo stable (not restoreWorks) (distinct finalFile before)))
(check-sat)
(get-value (count done i before ours finalFile conflict))
(pop)
