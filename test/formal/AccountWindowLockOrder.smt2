; Ranks stand for the exact account IDs ordered by the PostgreSQL C collation
; within one target relation. Each edge represents a writer holding one row
; and waiting for another writer's conflicting row lock in that same statement.
(set-logic QF_LIA)
(declare-const initial Int)
(declare-const held Int)
(declare-const next Int)
(declare-const otherHeld Int)
(declare-const otherNext Int)
(define-fun twoWriterCycle () Bool
  (and (distinct held otherHeld) (= next otherHeld) (= otherNext held)))

; Opposite acquisition orders admit the observed two-writer cycle.
(push)
(assert twoWriterCycle)
(check-sat)
(pop)

; In a common strict order a writer holding the higher row cannot wait back
; on the lower one. Extending an ordered wait chain preserves strict increase.
(push)
(assert (and twoWriterCycle (< held next) (< otherHeld otherNext)))
(check-sat)
(pop)
(push)
(assert (and (< initial held) (< held next) (not (< initial next))))
(check-sat)
(pop)

; A strictly increasing finite wait chain cannot end at its initial row.
(push)
(assert (and (< initial next) (= next initial)))
(check-sat)
(pop)
