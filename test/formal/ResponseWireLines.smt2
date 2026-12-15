; A unit is a decoded Unicode scalar. -1 is an empty write, never an input scalar.
; The prefix is arbitrary. The two-unit transition checks a split anywhere, including
; an empty write, BOM, bare CR and CRLF, against the same units presented together.
(set-logic ALL)
(define-sort Text () (Seq Int))
(define-fun empty () Text (as seq.empty Text))
(define-fun lf () Int 10)
(define-fun cr () Int 13)
(define-fun bom () Int 65279)
(define-fun code ((c Int)) Text (ite (< c 0) empty (seq.unit (ite (= c cr) lf c))))
(declare-datatypes () ((State (st (first Bool) (after-cr Bool) (out Text)))))
(define-fun step ((s State) (c Int)) State
  (ite (< c 0) s (st false (= c cr)
    (ite (or (and (first s) (= c bom)) (and (after-cr s) (= c lf))) (out s)
      (seq.++ (out s) (code c))))))
; A two-scalar chunk removes one leading BOM, a leading LF after a previous CR,
; and the LF of an internal CRLF. Each remaining CR contributes one line break.
(define-fun bulk2 ((s State) (a Int) (b Int)) State
  (ite (< a 0) (step s b) (ite (< b 0) (step s a)
    (st false (= b cr) (seq.++ (out s)
      (ite (or (and (first s) (= a bom)) (and (after-cr s) (= a lf))) empty (code a))
      (ite (and (= a cr) (= b lf)) empty (code b)))))))
(declare-const s State)(declare-const a Int)(declare-const b Int)
(assert (not (and (first s) (after-cr s))))
(assert (and (>= a (- 1)) (>= b (- 1))))
(echo "01 two adjacent units yield identical content and carry across a chunk boundary")
(push)(assert (distinct (step (step s a) b) (bulk2 s a b)))(check-sat)(pop)
(echo "02 any empty write preserves pending delimiter and BOM state")
(push)(assert (distinct (step s (- 1)) s))(check-sat)(pop)
(echo "03 one CRLF, including an intervening empty write, yields exactly one newline")
(push)(assert (distinct (out (step (step (step s cr) (- 1)) lf)) (seq.++ (out s) (seq.unit lf))))(check-sat)(pop)
(echo "04 only a leading BOM can be removed")
(push)(assert (not (first s)))(assert (distinct (out (step s bom)) (seq.++ (out s) (seq.unit bom))))(check-sat)(pop)
(echo "05 treating a bare CR as ordinary text disagrees even on one unit")
(push)(assert (= a cr))(assert (distinct (out (step s a)) (seq.++ (out s) (seq.unit a))))(check-sat)(get-value (a))(pop)

; Equal item IDs or typed call IDs already present in a terminal response are
; skipped by positional replay. The known sets have been seeded with every
; terminal identity. This is the induction step when all pairs match in place.
(declare-const done-id Int)(declare-const final-id Int)(declare-const done-call Int)(declare-const final-call Int)
(declare-const done-type Int)(declare-const final-type Int)
(declare-fun known-id (Int) Bool)(declare-fun known-call (Int Int) Bool)
(assert (=> (> final-id 0) (known-id final-id)))
(assert (=> (> final-call 0) (known-call final-type final-call)))
(define-fun in-place () Bool (or (and (> done-id 0) (= done-id final-id))
  (and (> done-call 0) (= done-call final-call) (= done-type final-type))))
(define-fun skip () Bool (or (and (> done-id 0) (known-id done-id))
  (and (> done-call 0) (known-call done-type done-call))))
(echo "06 an in-place identity match cannot insert or replace a terminal item")
(push)(assert in-place)(assert (not skip))(check-sat)(pop)
(echo "07 call ID alone can conflate two different output types")
(push)(assert (= done-id 0))(assert (> done-call 0))(assert (= done-call final-call))
(assert (distinct done-type final-type))(assert (not skip))(check-sat)(get-value (done-call done-type final-type))(pop)

(declare-const current Int)(declare-const issuer Int)
(declare-const closed Bool)(declare-const completed Bool)(declare-const needs-fallback Bool)
(define-fun cancel () Bool (and (not closed) (not completed) needs-fallback (= current issuer)))
(echo "08 an old interrupt completion cannot abort a successor request")
(push)(assert (distinct current issuer))(assert cancel)(check-sat)(pop)
(echo "09 testing only the current completion bit can abort a later live request")
(push)(assert (distinct current issuer))(assert (not closed))(assert (not completed))(assert needs-fallback)
(assert (not cancel))(check-sat)(get-value (issuer current))(pop)

; Nonnegative counts of scalar widths in serialized JSON (isolated surrogates
; are escaped by JSON.stringify). Compare JS code units to actual UTF-8 bytes.
(declare-const ascii Int)(declare-const two Int)(declare-const three Int)(declare-const astral Int)
(assert (and (>= ascii 0) (>= two 0) (>= three 0) (>= astral 0)))
(define-fun units () Int (+ ascii two three (* 2 astral)))
(define-fun bytes () Int (+ ascii (* 2 two) (* 3 three) (* 4 astral)))
(echo "10 using string.length as the exact charge only when lengths match cannot retain a non-ASCII scalar as ASCII")
(push)(assert (= units bytes))(assert (> (+ two three astral) 0))(check-sat)(pop)
(define-fun max-content-bytes () Int
  (ite (= units bytes) units (ite (>= bytes (* 2 units)) (* 2 units) bytes)))
(echo "11 choosing ASCII, UTF-16 or UTF-8 storage cannot exceed the recorded content-byte charge")
(push)(assert (> max-content-bytes bytes))(check-sat)(pop)
(echo "12 charging every envelope by UTF-16 length can admit over-budget Unicode")
(declare-const cap Int)
(push)(assert (<= units cap))(assert (> bytes cap))(check-sat)(get-value (cap units bytes two three astral))(pop)
