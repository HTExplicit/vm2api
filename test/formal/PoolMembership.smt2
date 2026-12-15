; A membership is a partial function slot -> pool (0 means absent).
; Model one committed snapshot of the unique vm_id index. Each group of
; statements either commits as a unit or rolls back. The inventory includes
; file names, parsed identities and remaining mirror rows, even if unreadable.
(set-logic ALL)
(declare-const owner (Array Int Int))
(declare-const target Int)
(assert (> target 0))
(declare-const wanted (Array Int Bool))
(declare-const k Int)
(declare-const other Int)
(define-fun foreign ((x Int)) Bool
  (and (select wanted x) (distinct (select owner x) 0) (distinct (select owner x) target)))
(define-fun allowed () Bool (forall ((x Int)) (not (foreign x))))
(declare-const commit Bool)
(define-fun next ((x Int)) Int
  (ite (and commit allowed)
    (ite (select wanted x) target (ite (= (select owner x) target) 0 (select owner x)))
    (select owner x)))
; A conflict anywhere blocks the entire replacement, including unrelated IDs.
(push)(assert (foreign other))(assert (distinct (next k) (select owner k)))(check-sat)(pop)
; Rollback preserves the previous mapping.
(push)(assert (not commit))(assert (distinct (next k) (select owner k)))(check-sat)(pop)
; After a successful replacement the target has exactly the requested members.
(push)(assert commit)(assert allowed)
(assert (distinct (= (next k) target) (select wanted k)))(check-sat)(pop)
; Never steal a slot from an unrelated pool.
(push)(assert (distinct (select owner k) 0))(assert (distinct (select owner k) target))
(assert (distinct (next k) (select owner k)))(check-sat)(pop)
; A successful replacement is possible, including removal and addition.
(push)(assert commit)(assert allowed)(assert (select wanted k))(assert (not (select wanted other)))
(assert (= (select owner k) 0))(assert (= (select owner other) target))
(check-sat)(get-value (target k other (next k) (next other)))(pop)

(declare-const files (Array Int Bool))
(declare-const parsed (Array Int Bool))
(declare-const mirrors (Array Int Bool))
(define-fun known ((x Int)) Bool (or (select files x) (select parsed x) (select mirrors x)))
(define-fun removed ((x Int)) Bool (and (distinct (select owner x) 0) (not (known x))))
(define-fun pruned ((x Int)) Int (ite (and commit (removed x)) 0 (select owner x)))
(push)(assert (known k))(assert (distinct (pruned k) (select owner k)))(check-sat)(pop)
(push)(assert (not commit))(assert (distinct (pruned k) (select owner k)))(check-sat)(pop)
(push)(assert commit)(assert (not (known k)))(assert (distinct (pruned k) 0))(check-sat)(pop)
; RETURNING keys identify exactly the memberships changed by a committed prune.
(push)(assert (distinct (and commit (removed k)) (distinct (pruned k) (select owner k))))(check-sat)(pop)
; A second pass on an unchanged inventory removes nothing.
(define-fun removedAgain ((x Int)) Bool (and (distinct (pruned x) 0) (not (known x))))
(push)(assert commit)(assert (removedAgain k))(check-sat)(pop)
; A scan based only on decoded IDs discards an unreadable but present file.
(push)(assert (= (select owner k) target))(assert (select files k))
(assert (not (select parsed k)))(assert (not (select mirrors k)))
(assert (distinct (pruned k) 0))(check-sat)(get-value (k (select files k) (select parsed k) (pruned k)))(pop)
; Separate autocommits leave one member gone if the next deletion fails.
(push)(assert (distinct k other))(assert (removed k))(assert (removed other))(assert (not commit))
(define-fun oldPartial ((x Int)) Int (ite (= x k) 0 (select owner x)))
(assert (distinct (pruned k) (oldPartial k)))(assert (= (pruned other) (oldPartial other)))
(check-sat)(get-value (k other (oldPartial k) (oldPartial other) (pruned k) (pruned other)))(pop)

; Two complete replacements of a single pool. When both clear first, the
; old unlocked schedule can produce a union belonging to neither writer.
(declare-const a (Array Int Bool))
(declare-const b (Array Int Bool))
(define-fun merged ((x Int)) Bool (or (select a x) (select b x)))
(push)(assert (distinct (merged k) (select a k)))(assert (distinct (merged other) (select b other)))
(check-sat)(get-value (k other (select a k) (select b k) (select a other) (select b other)))(pop)
; PostgreSQL row lock gives both slots the same transaction order. This
; assumes cooperating writers, READ COMMITTED, and no third mutation.
(declare-const aLast Bool)
(define-fun serialized ((x Int)) Bool (ite aLast (select a x) (select b x)))
(push)(assert (distinct (serialized k) (select a k)))(assert (distinct (serialized other) (select b other)))
(check-sat)(pop)
