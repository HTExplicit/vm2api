; Logical passes over the two source streams, not physical block reads.
; The old shape has one pending reference scan per idle position.
; A set-based plan uses one shared pair of history scans if needed.
; The per-step claims express the inductive bound when another idle
; position is added. Membership probes and receipt matching have their
; own costs. Runtime properties count actual source expressions.
(set-logic QF_LIA)
(declare-const idle Int)
(declare-const attempts Int)
(declare-const receipts Int)
(assert (and (>= idle 0) (>= attempts 0) (>= receipts 0)))
(define-fun rows () Int (+ attempts receipts))
(define-fun work ((n Int)) Int (ite (> n 0) rows 0))
(define-fun next () Int (work (+ idle 1)))

(echo "01 An empty inactive set needs no historical scan")
(push)
(assert (distinct (work 0) 0))
(check-sat)
(pop)

(echo "02 Any number of inactive positions needs at most one pair of scans")
(push)
(assert (> (work idle) rows))
(check-sat)
(pop)

(echo "03 Adding an idle position to a nonempty set leaves its scan bound unchanged")
(push)
(assert (and (> idle 0) (distinct next (work idle))))
(check-sat)
(pop)

(echo "04 Only the first idle source can increase the history work")
(push)
(assert (and (> next (work idle)) (distinct idle 0)))
(check-sat)
(pop)

(echo "05 Two independent full scans can exceed this budget")
(push)
(assert (and (= idle 2) (> rows 0) (> (+ rows rows) (work idle))))
(check-sat)
(get-value (idle attempts receipts rows (work idle)))
(pop)
