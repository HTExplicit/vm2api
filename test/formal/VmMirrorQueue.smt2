; One process, ordered PostgreSQL statements and private snapshots. An insert
; carries a fresh serial representing object identity. Deletes of one key are
; equivalent. The acknowledgment rules say nothing about progress during a
; permanent outage or a process crash.
(set-logic ALL)
(declare-datatypes () ((Op idle dropRow (writeRow (serial Int) (payload Int)))))
(declare-const sent Op)
(declare-const pending Op)
(declare-const reply Bool)
(declare-const committed Bool)
(assert (distinct sent idle))
(assert (=> reply committed))
(define-fun ack ((snapshot Op) (live Op) (ok Bool)) Op
  (ite (and ok (= snapshot live)) idle live))
(define-fun remaining () Op (ack sent pending reply))
; Rejection, including a lost reply after commit, preserves the newest request.
(push)(assert (not reply))(assert (distinct remaining pending))(check-sat)(pop)
; A different write or delete is never consumed by an old reply.
(push)(assert (distinct pending sent))(assert (distinct remaining pending))(check-sat)(pop)
; A success for the unchanged entry consumes it exactly once.
(push)(assert reply)(assert (= sent pending))(assert (distinct remaining idle))(check-sat)(pop)
(declare-const db Op)
(define-fun actual () Op (ite committed sent db))
(define-fun drain ((waiting Op) (old Op)) Op (ite (= waiting idle) old waiting))
; Given eventual success and no further edits, the last explicit operation wins.
(push)(assert (distinct pending idle))
(assert (distinct (drain remaining actual) pending))(check-sat)(pop)
; Reinstating an old snapshot on rejection can revive a deleted slot.
(push)(assert ((_ is writeRow) sent))(assert (= pending dropRow))(assert (not reply))
(assert (distinct (drain sent actual) pending))(check-sat)(get-value (sent pending remaining))(pop)

; The real queue is keyed by slot ID. Completion on another key cannot
; change either the queued value or the deletion guard for this key.
(declare-const live (Array Int Op))
(declare-const key Int)
(declare-const other Int)
(define-fun afterAck () (Array Int Op)
  (store live key (ack sent (select live key) reply)))
(push)(assert (distinct key other))
(assert (distinct (select afterAck other) (select live other)))(check-sat)(pop)
(declare-const rowExists Bool)
(declare-const fileExists Bool)
(define-fun restore () Bool (and rowExists (not fileExists) (distinct pending dropRow)))
(push)(assert (= pending dropRow))(assert restore)(check-sat)(pop)
; In the old recovery pass a valid DB row was sufficient, even during DELETE.
(push)(assert (= pending dropRow))(assert rowExists)(assert (not fileExists))
(assert (not restore))(check-sat)(get-value (pending rowExists fileExists))(pop)
; Omitting pending upserts from the retry condition loses the last write.
(declare-const pointer Bool)
(define-fun oldRetry () Bool (or pointer (= pending dropRow)))
(define-fun retry () Bool (or pointer (distinct remaining idle)))
(push)(assert ((_ is writeRow) pending))(assert (not reply))(assert (not oldRetry))
(assert retry)(check-sat)(get-value (pending oldRetry retry))(pop)
(push)(assert (not reply))(assert (distinct pending idle))(assert (not retry))(check-sat)(pop)

; A watcher may update a conflicting row only if its timestamp is newer at
; the write itself. Millisecond time is not a content hash.
(declare-const observed Int)
(declare-const earlier Int)
(declare-const current Int)
(assert (and (>= observed 0) (>= current 0) (>= earlier 0)))
(define-fun watchWrite () Int (ite (> observed current) observed current))
(push)(assert (< watchWrite current))(check-sat)(pop)
(push)(assert (< earlier observed))(assert (< observed current))
(assert (< (ite (> observed earlier) observed current) current))
(check-sat)(get-value (earlier observed current)) (pop)

; One batch covers the next at most 100 distinct requested keys.
(declare-const n Int)
(assert (> n 0))
(define-fun batches () Int (div (+ n 99) 100))
(push)(assert (or (< (* 100 batches) n) (>= (* 100 (- batches 1)) n)))(check-sat)(pop)
(declare-const victims (Array Int Bool))
(declare-const rows (Array Int Bool))
(define-fun remains ((id Int)) Bool (and (select rows id) (not (select victims id))))
(push)(assert (not (select victims key)))
(assert (distinct (remains key) (select rows key)))(check-sat)(pop)
(push)(assert (select victims key))(assert (remains key))(check-sat)(pop)
