; A deferred observation is the last outstanding operation in a Node process.
; Separate a reply, the in-process failure callback and the presence of
; another active handle. Count a wait as settled when its continuation is
; enqueued. This assumes a delivered callback and ordinary microtask progress.
; A timer associated with waitAsync alone does not keep the process alive.
(set-logic QF_LIA)
(declare-const registered Bool)
(declare-const workerError Bool)
(declare-const workerExited Bool)
(declare-const otherHandle Bool)
(declare-const published Bool)
(declare-const replyWoke Bool)
(declare-const timerDue Bool)
(declare-const previousGap Bool)
(define-fun discarded () Bool (or workerError workerExited))
(define-fun live () Bool (or (not workerExited) otherHandle))
(define-fun timeout () Bool (and timerDue live))
(define-fun listening () Bool (and registered (not replyWoke) (not timeout)))
(assert (=> replyWoke (and registered published)))
(assert (=> (not registered) published))
; In the absence of failure, an ordinary delivered reply wakes its waiter.
(assert (=> (and registered published (not discarded)) replyWoke))
(define-fun oldDone () Bool (not listening))
(define-fun notified () Bool (and discarded listening))
(define-fun done () Bool (or oldDone notified))
(define-fun eligible () Bool (and done published (not discarded) (not previousGap)))
; 1. Counterexample when the worker is the last live handle and exits silently.
(push)
(assert (and registered workerExited (not workerError) (not otherHandle) (not published) timerDue))
(assert (and (not oldDone) done))
(check-sat)
(get-value (registered workerExited otherHandle timerDue timeout oldDone notified done))
(pop)
; 2. A delivered exit always schedules completion, even without an error.
(push)
(assert workerExited)
(assert (not done))
(check-sat)
(pop)
; 3. An error that precedes exit also schedules completion.
(push)
(assert (and workerError (not workerExited)))
(assert (not done))
(check-sat)
(pop)
; 4. A partially published or late reply cannot be used after discard.
(push)
(assert (and discarded published))
(assert eligible)
(check-sat)
(pop)
; 5. The ordinary path with a timely answer still permits reuse.
(push)
(assert (and registered replyWoke eligible))
(check-sat)
(get-value (registered published replyWoke discarded eligible))
(pop)
; 6. A second callback cannot complete a wait twice. The first notification
; takes its registered listener out of the wait queue.
(define-fun listeners () Int (ite listening 1 0))
(define-fun onError () Int (ite (and workerError (> listeners 0)) 1 0))
(define-fun onExit () Int (ite (and workerExited (> (- listeners onError) 0)) 1 0))
(push)
(assert (distinct (+ onError onExit) (ite notified 1 0)))
(check-sat)
(pop)
; 7. With no callback, reply or live timer there is no progress guarantee.
(push)
(assert (and registered (not timerDue) (not discarded) (not published) (not done)))
(check-sat)
(get-value (registered timerDue discarded published done))
(pop)
; 8. Losing the listener before posting the reply cannot certify the cache.
(push)
(assert previousGap)
(assert eligible)
(check-sat)
(pop)
