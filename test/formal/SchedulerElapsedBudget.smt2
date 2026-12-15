; Startup and reconnect deadlines are local durations. The representation
; uses integer time ticks. Ignore clock quantisation, event-loop stalls inside
; an individual wait and cancellation. This proves the branch decisions, not
; real-time completion. Persisted times, RPM observations and lease metadata
; are deliberately not expressed in this time domain.
(set-logic QF_LIA)
(declare-const budget Int)
(declare-const elapsed Int)
(declare-const later Int)
(declare-const monoOrigin Int)
(declare-const wallOrigin Int)
(declare-const jump Int)
(assert (and (> budget 0) (>= monoOrigin 0) (>= elapsed 0) (>= later elapsed)))
(define-fun monoDeadline () Int (+ monoOrigin budget))
(define-fun wallDeadline () Int (+ wallOrigin budget))
(define-fun wallNow () Int (+ wallOrigin elapsed jump))
(define-fun left ((t Int)) Int (- monoDeadline (+ monoOrigin t)))
(define-fun mayStart () Bool (< (+ monoOrigin elapsed) monoDeadline))
(define-fun over () Bool (> (+ monoOrigin elapsed) monoDeadline))

(echo "01 Startup still has time before the budget regardless of wall time")
(push)
(assert (and (< elapsed budget) (not mayStart)))
(check-sat)
(pop)

(echo "02 The startup loop stops at the exact boundary")
(push)
(assert (and (>= elapsed budget) mayStart))
(check-sat)
(pop)

(echo "03 A reconnect completed on the deadline remains eligible")
(push)
(assert (and (= elapsed budget) over))
(check-sat)
(pop)

(echo "04 A reconnect beyond the deadline cannot issue another retry")
(push)
(assert (and (> elapsed budget) (not over)))
(check-sat)
(pop)

(echo "05 Remaining time cannot increase between monotone samples")
(push)
(assert (> (left later) (left elapsed)))
(check-sat)
(pop)

(echo "06 An unchanged wall clock yields the same remaining budget")
(push)
(assert (and (= jump 0) (distinct (left elapsed) (- wallDeadline wallNow))))
(check-sat)
(pop)

(echo "07 A forward adjustment can exhaust a five second wall deadline immediately")
(push)
(assert (and (= budget 5000) (= elapsed 0) (= jump 6000) mayStart (> wallNow wallDeadline)))
(check-sat)
(get-value (budget elapsed jump mayStart wallNow wallDeadline))
(pop)

(echo "08 A backward step can mask expiry of a reconnect window")
(push)
(assert (and (= budget 300) (= elapsed 301) (= jump (- 1000)) over (< wallNow wallDeadline)))
(check-sat)
(get-value (budget elapsed jump over wallNow wallDeadline))
(pop)
