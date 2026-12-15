; A window is a sorted multiset of integer millisecond admission times.
; Quantifier-free obligations use arbitrary indices and values, so the
; insertion step and prefix-removal arguments do not bound the traffic count.
(set-logic QF_AUFLIA)
(define-fun live ((t Int) (now Int)) Bool (< (- now t) 60000))
(declare-const rows (Array Int Int))
(declare-const n Int)
(declare-const pos Int)
(declare-const i Int)
(declare-const time Int)
(declare-const now Int)
(declare-const x Int)
(declare-const y Int)
(declare-const head Int)
(declare-const limit Int)
(declare-const expired Int)

; Inserting at the upper bound preserves order for any adjacent pair.
(define-fun added ((j Int)) Int
  (ite (< j pos) (select rows j)
       (ite (= j pos) time (select rows (- j 1)))))
(push)
(assert (and (>= n 0) (<= 0 pos) (<= pos n) (<= 0 i) (< i n)))
(assert (<= (select rows (- i 1)) (select rows i)))
(assert (<= (select rows i) (select rows (+ i 1))))
(assert (=> (> pos 0) (<= (select rows (- pos 1)) time)))
(assert (=> (< pos n) (<= time (select rows pos))))
(assert (> (added i) (added (+ i 1))))
(check-sat)
(pop)

; Every earlier event expires with the head. Every later one survives with it.
(push)
(assert (and (<= x y) (not (live y now)) (live x now)))
(check-sat)
(pop)
(push)
(assert (and (<= x y) (live x now) (not (live y now))))
(check-sat)
(pop)
; The old endpoint is open, including when many timestamps are equal.
(push)
(assert (or (live (- now 60000) now) (not (live (- now 59999) now))))
(check-sat)
(pop)
; Compacting the consumed prefix preserves the logical timestamp at each offset.
(define-fun compacted ((j Int)) Int (select rows (+ head j)))
(push)
(assert (and (<= 0 head) (<= head n) (<= 0 i) (< i (- n head))))
(assert (distinct (compacted i) (select rows (+ head i))))
(check-sat)
(pop)
; After a non-compacting expiry the backing storage is less than twice the live count.
(push)
(assert (and (> n 0) (<= 0 head) (< (* 2 head) n) (>= n (* 2 (- n head)))))
(check-sat)
(pop)
; When the limit drops, the blocking order statistic is at zero-based n-limit.
; Before that timestamp expires, at most n-limit events have expired.
(push)
(assert (and (> limit 0) (>= n limit) (<= 0 expired) (<= expired (- n limit))))
(assert (< (- n expired) limit))
(check-sat)
(pop)
; When it expires, ties can only increase the number removed.
(push)
(assert (and (> limit 0) (>= n limit) (> expired (- n limit)) (<= expired n)))
(assert (>= (- n expired) limit))
(check-sat)
(pop)
; A sweep may remove an identity only if its newest event has expired.
(push)
(assert (and (<= x y) (>= (- now y) 60000) (live x now)))
(check-sat)
(pop)

; Delayed completions: the last append need not be the latest event.
(push)
(assert (and (= now 60010) (= x 11) (= y 10) (live x now) (not (live y now))))
(check-sat)
(get-value (x y now))
(pop)
; Returning the expiry of the first event is too early after a limit reduction.
(push)
(assert (and (= n 3) (= limit 1) (= expired 1) (>= (- n expired) limit)))
(check-sat)
(get-value (n limit expired))
(pop)
; A closed lower bound would still count an event at its expiry.
(push)
(assert (and (= time 0) (= now 60000) (<= (- now time) 60000) (not (live time now))))
(check-sat)
(get-value (time now))
(pop)
