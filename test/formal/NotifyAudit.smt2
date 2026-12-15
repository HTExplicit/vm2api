; t is the timestamp's collation rank. A non-NULL text ID uses its collation rank
; and a NULL SQLite ID uses its unique signed 64-bit rowid. Higher keys come first.
(set-logic QF_LIA)
(define-fun older ((t Int) (named Bool) (id Int) (u Int) (other Bool) (key Int)) Bool
  (or (< t u) (and (= t u) (or (and (not named) other) (and (= named other) (< id key))))))
(declare-const ta Int)(declare-const tb Int)(declare-const tc Int)
(declare-const na Bool)(declare-const nb Bool)(declare-const nc Bool)
(declare-const a Int)(declare-const b Int)(declare-const c Int)
; A continuation cannot include its own boundary.
(push)(assert (older ta na a ta na a))(check-sat)(pop)
; A boundary inside an equal-timestamp group still separates every pair of distinct keys.
(push)(assert (= ta tb))(assert (or (distinct na nb) (distinct a b)))
  (assert (= (older ta na a tb nb b) (older tb nb b ta na a)))(check-sat)(pop)
; Following another page cannot move back to an earlier page.
(push)(assert (older ta na a tb nb b))(assert (older tb nb b tc nc c))
  (assert (not (older ta na a tc nc c)))(check-sat)(pop)
; A timestamp-only cursor loses a remaining tied record.
(push)(assert (= ta tb))(assert (older ta na a tb nb b))(assert (not (< ta tb)))(check-sat)(pop)
; If trimming changes a boundary to the exact ID of a remaining row, the strict seek skips it.
(push)(assert (< a b))(assert (older ta true a ta true b))
  (assert (not (older ta true a ta true a)))(check-sat)(pop)
; Overfetching one row is enough to tell whether a page of a finite ordered result has a successor.
(declare-const size Int)(declare-const remaining Int)
(assert (> size 0))(assert (>= remaining 0))
(define-fun seen () Int (ite (> remaining size) (+ size 1) remaining))
(push)(assert (distinct (> seen size) (> remaining size)))(check-sat)(pop)
; The rolling KPI and the series count only times in their respective closed observation intervals.
(declare-const start Int)(declare-const now Int)(assert (<= start now))
(push)(assert (> ta now))(assert (and (>= ta start) (<= ta now)))(check-sat)(pop)
(push)(assert (> ta now))(assert (>= ta start))(check-sat)(pop)
; Sums of mutually exclusive delivery decisions partition the recognized evaluation count.
(declare-const sent Int)(declare-const failed Int)(declare-const suppressed Int)
(declare-const merged Int)(declare-const skipped Int)
(assert (and (>= sent 0) (>= failed 0) (>= suppressed 0) (>= merged 0) (>= skipped 0)))
(define-fun attempts () Int (+ sent failed))
(define-fun noise () Int (+ suppressed merged skipped))
(push)(assert (distinct (+ attempts noise) (+ sent failed suppressed merged skipped)))(check-sat)(pop)
(push)(assert (= (+ attempts noise) 0))(assert (> sent 0))(check-sat)(pop)
; Updating the same incident without an explicit first observation never advances its start.
(declare-const first Int)(declare-const wrote Bool)(declare-const explicit Bool)(declare-const supplied Int)
(define-fun nextFirst () Int (ite (and wrote explicit) supplied first))
(push)(assert (not explicit))(assert (distinct first nextFirst))(check-sat)(pop)
; Replacing the start with request time on each update gives a different incident duration.
(push)(assert (not explicit))(assert (< first now))(assert (distinct nextFirst now))(check-sat)(pop)

; A validated normal UTC clock has identical lexical and instant membership.
; For an exceptional clock, correct a whole group of equal stamps exactly once.
(declare-const exceptional Bool)(declare-const counted Bool)(declare-const inWindow Bool)
(declare-const multiplicity Int)(assert (>= multiplicity 0))
(assert (=> (not exceptional) (= counted inWindow)))
(define-fun lexicalCount () Int (ite counted multiplicity 0))
(define-fun instantCount () Int (ite inWindow multiplicity 0))
(define-fun correction () Int (ite exceptional (- instantCount lexicalCount) 0))
(push)(assert (distinct (+ lexicalCount correction) instantCount))(check-sat)(pop)
; Adding all matching exceptional rows without subtracting their prior count can double-count.
(push)(assert exceptional)(assert counted)(assert inWindow)
  (assert (distinct (+ lexicalCount instantCount) instantCount))(check-sat)(pop)
