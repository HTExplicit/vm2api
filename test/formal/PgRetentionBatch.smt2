; Run with z3 PgRetentionBatch.smt2. Expected: unsat, sat, unsat, sat, unsat.
(set-logic AUFLIA)
(declare-sort Relation 0)
(declare-sort Position 0)
(declare-fun selected (Relation Position) Bool)
(declare-const relation Relation)
(declare-const pos Position)
(define-fun positionInBatch () Bool (exists ((r Relation)) (selected r pos)))

; Probing positions first preserves every selected physical tuple, in an arbitrary statement snapshot.
(push)
(assert (distinct (selected relation pos) (and positionInBatch (selected relation pos))))
(check-sat)(pop)
; A position-only delete can also hit an unselected tuple in a different relation.
(push)
(assert positionInBatch)(assert (not (selected relation pos)))
(check-sat)(pop)

; The logical-byte prefix rule uses one statement's current row sizes and a total row order.
(declare-const older Int)(declare-const bytes Int)(declare-const newer Int)(declare-const cap Int)
(assert (and (>= older 0) (>= bytes 0) (>= newer 0) (> cap 0)))
(define-fun excess () Int (- (+ older bytes newer) cap))
(push)
(assert (distinct (< older excess) (> (+ bytes newer) cap)))
(check-sat)(pop)
; A retained payload can shrink between committed batches and invalidate the old cutoff.
(declare-const smaller Int)
(push)
(assert (and (>= smaller 0) (< smaller newer) (> (+ bytes newer) cap) (<= (+ bytes smaller) cap)))
(check-sat)(pop)

; Publishing a committed receipt transfer preserves the sum, including a failed boundary write.
(declare-const live Int)(declare-const archive Int)(declare-const charge Int)(declare-const commit Bool)
(define-fun transferred () Int (ite commit charge 0))
(push)
(assert (distinct (+ (- live transferred) (+ archive transferred)) (+ live archive)))
(check-sat)(pop)
