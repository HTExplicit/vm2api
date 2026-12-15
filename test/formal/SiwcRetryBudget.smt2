; 57282c0f6. One serialized request. Count the initial dispatch as
; attempt 1. Counters are global except for the same-account retry count,
; which may reset after a switch. Account switches and an explicit
; history miss are distinct from an uncertain post-send interruption.
; Eligibility and delivery flags are inputs supplied by the transport.
; This model does not assert remote exactly-once execution.
(set-logic QF_LIA)
(declare-const cap Int)
(declare-const localCap Int)
(declare-const attempts Int)
(declare-const localRetries Int)
(declare-const dialsRetried Int)
(declare-const historyRetried Int)
(declare-const category Int)
(declare-const aborted Bool)
(declare-const committed Bool)
(declare-const available Bool)
(assert (and (<= 1 cap) (<= cap 64) (<= 0 localCap) (<= localCap 16)))
; 0 = success, 1 = pre-send failure, 2 = uncertain delivery,
; 3 = explicit previous_response_not_found, 4 = explicit switchable failure.
(assert (and (<= 0 category) (<= category 4)))
(define-fun inv ((n Int) (r Int) (d Int) (h Int)) Bool
  (and (<= 1 n) (<= n cap) (<= 0 r) (<= r localCap) (< r n)
       (<= 0 d) (<= d 1) (<= 0 h) (<= h 1) (< (+ d h) n)))
(assert (inv attempts localRetries dialsRetried historyRetried))
(define-fun possible () Bool (and (< attempts cap) (not aborted) (not committed)))
(define-fun oldReconnect () Bool (and possible (= category 1) (< localRetries localCap)))
(define-fun reconnect () Bool (and oldReconnect (= dialsRetried 0)))
(define-fun restore () Bool (and possible (= category 3) (= historyRetried 0)))
(define-fun switch () Bool (and possible (= category 4) available))
(define-fun retry () Bool (or reconnect restore switch))
(define-fun nextN () Int (ite retry (+ 1 attempts) attempts))
(define-fun nextR () Int (ite switch 0 (ite reconnect (+ 1 localRetries) localRetries)))
(define-fun nextD () Int (ite reconnect (+ 1 dialsRetried) dialsRetried))
(define-fun nextH () Int (ite restore (+ 1 historyRetried) historyRetried))

(echo "01 An initial dispatch satisfies the invariant")
(push)
(assert (not (inv 1 0 0 0)))
(check-sat)
(pop)

(echo "02 Every permitted transition preserves all four counter bounds")
(push)
(assert (not (inv nextN nextR nextD nextH)))
(check-sat)
(pop)

(echo "03 No further dispatch follows uncertain delivery")
(push)
(assert (and (= category 2) retry))
(check-sat)
(pop)

(echo "04 Cancellation, committed output and exhausted budgets stop recovery")
(push)
(assert (and (or aborted committed (= attempts cap)) retry))
(check-sat)
(pop)

(echo "05 One transport reconnect per request even after a switch")
(push)
(assert (and (= dialsRetried 1) reconnect))
(check-sat)
(pop)

(echo "06 A history miss and a reconnect cannot debit the same attempt")
(push)
(assert (and restore reconnect))
(check-sat)
(pop)

(echo "07 All recovery actions strictly decrease the remaining budget")
(push)
(assert (and retry (>= (- cap nextN) (- cap attempts))))
(check-sat)
(pop)

(echo "08 Positive pre-send recovery is reachable at budget two")
(push)
(assert (and reconnect (= attempts 1) (= cap 2)))
(check-sat)
(get-value (attempts localRetries dialsRetried nextN nextD))
(pop)

(echo "09 A new history miss may consume the last distinct attempt")
(push)
(assert (and restore (= dialsRetried 1) (= cap 3) (= nextN cap)))
(check-sat)
(get-value (attempts nextN nextD nextH))
(pop)

(echo "10 Checking only local limits would permit a second reconnect")
(push)
(assert (and oldReconnect (not reconnect) (= attempts 2) (= localRetries 1) (= cap 3)))
(check-sat)
(get-value (attempts localRetries localCap dialsRetried cap))
(pop)
