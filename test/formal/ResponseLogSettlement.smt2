; The response persister observes handler exits and response events. A separate
; live-cache abort before handler exit can still be followed by a disconnect diagnostic.
(set-logic ALL)
(declare-datatypes () ((Phase Active Flushing Written Aborted)
                       (Event Finish Explicit Close Throw ExitOpen ExitEnded ExitDone ExitUnknown)))
(define-fun terminal ((s Phase)) Bool (or (= s Written) (= s Aborted)))
(define-fun next ((s Phase) (e Event) (hooks Bool)) Phase
  (ite (terminal s) s
    (ite (or (= e Finish) (= e Explicit) (= e ExitDone) (and (= e Close) (= s Flushing))) Written
      (ite (or (= e Throw) (= e ExitOpen) (and (= e ExitUnknown) (not hooks))) Aborted
        (ite (= e ExitEnded) (ite hooks Flushing Written) s)))))
(declare-const s Phase)(declare-const e Event)(declare-const hooks Bool)
(define-fun after () Phase (next s e hooks))
(declare-const writes Int)(declare-const aborts Int)
(define-fun counted ((p Phase) (w Int) (a Int)) Bool
  (and (= w (ite (= p Written) 1 0)) (= a (ite (= p Aborted) 1 0))))
(define-fun w1 () Int (+ writes (ite (and (not (terminal s)) (= after Written)) 1 0)))
(define-fun a1 () Int (+ aborts (ite (and (not (terminal s)) (= after Aborted)) 1 0)))

(echo "An initially active persister has made no terminal callbacks")
(push)(assert (not (counted Active 0 0)))(check-sat)(pop)
(echo "Induction: any event preserves the correspondence between terminal phase and callback counts")
(push)(assert (counted s writes aborts))(assert (not (counted after w1 a1)))(check-sat)(pop)
(echo "The two terminal callbacks cannot both run after any valid prefix")
(push)(assert (counted s writes aborts))(assert (> (+ w1 a1) 1))(check-sat)(pop)
(echo "A terminal phase is absorbing for every later event")
(push)(assert (terminal s))(assert (distinct s after))(check-sat)(pop)
(echo "A draining response commits on either event even when close arrives first")
(push)(assert (or (= e Close) (= e Finish)))
(assert (distinct (next (next Active ExitEnded true) e true) Written))(check-sat)(pop)
(echo "A completed hookless response is persisted at exit")
(push)(assert (distinct (next Active ExitEnded false) Written))(check-sat)(pop)
(echo "An adapter with unknown writability keeps listening for finish")
(push)(assert (distinct (next (next Active ExitUnknown true) Finish true) Written))(check-sat)(pop)

; In the old persister both aborting exits left its settled flag false.
; A thrown exit detached finish. An open exit also left the finish listener attached.
(declare-const thrown Bool)(declare-const late Event)
(define-fun old-writes () Int (ite (or (= late Explicit) (and (not thrown) (= late Finish))) 1 0))
(echo "Old thrown exit followed by explicit persistence produced a second terminal action")
(push)(assert thrown)(assert (= late Explicit))(assert (> (+ 1 old-writes) 1))
(check-sat)(get-value (thrown late old-writes))(pop)
(echo "Old open exit followed by finish produced a second terminal action")
(push)(assert (not thrown))(assert (= late Finish))(assert (> (+ 1 old-writes) 1))
(check-sat)(get-value (thrown late old-writes))(pop)

; A synchronous finish can precede the verdict returned by the authentication
; dependency. The row becomes observable when both observations are available.
(declare-datatypes () ((Verdict Pending Granted Denied) (Row NoRow NormalRow DenialRow)))
(define-fun row ((v Verdict) (done Bool)) Row
  (ite (or (not done) (= v Pending)) NoRow (ite (= v Denied) DenialRow NormalRow)))
(declare-const verdict Verdict)
(assert (distinct verdict Pending))
(echo "Finish while awaiting authentication cannot commit a row with default metadata")
(push)(assert (distinct (row Pending true) NoRow))(check-sat)(pop)
(echo "After either arrival order the stored classification equals the resolved verdict")
(push)(assert (distinct (row verdict true) (ite (= verdict Denied) DenialRow NormalRow)))(check-sat)(pop)
(echo "At most one of the first observation and the subsequent completion can issue the write")
(declare-const authFirst Bool)
(define-fun firstRow () Row (ite authFirst (row verdict false) (row Pending true)))
(push)(assert (and (distinct firstRow NoRow) (distinct (row verdict true) NoRow)))(check-sat)(pop)
(echo "The eager pre-verdict snapshot could persist a denial without its auth error")
(define-fun eager ((v Verdict) (finished Bool)) Row
  (ite (not finished) NoRow (ite (= v Denied) DenialRow NormalRow)))
(push)(assert (not authFirst))(assert (= verdict Denied))
(assert (distinct (eager Pending true) (row verdict true)))
(check-sat)(get-value (authFirst verdict (eager Pending true) (row verdict true)))(pop)

; Inference may still be reading a request when its response finishes. A
; reservation holds one cache lock until commit or rollback closes it.
(declare-datatypes () ((PruneEvent Prepare Commit Rollback)))
(declare-const pruneEvent PruneEvent)(declare-const sealed Bool)(declare-const held Bool)
(declare-const acquired Int)(declare-const released Int)
(assert (and (>= released 0) (= (- acquired released) (ite held 1 0)) (=> sealed (not held))))
(define-fun closing () Bool (distinct pruneEvent Prepare))
(define-fun acquireNow () Bool (and (not sealed) (not held) (not closing)))
(define-fun releaseNow () Bool (and closing held))
(define-fun heldAfter () Bool (and (not closing) (or held acquireNow)))
(echo "Every outstanding prune lock has exactly one more acquisition than release")
(push)(assert (distinct (- (+ acquired (ite acquireNow 1 0)) (+ released (ite releaseNow 1 0)))
                        (ite heldAfter 1 0)))(check-sat)(pop)
(echo "After either terminal action a later prepare cannot hold a reservation")
(push)(assert (or closing sealed))(assert heldAfter)(check-sat)(pop)
(echo "Without sealing an early finish, prepare could acquire after its release hooks were removed")
(define-fun unguardedAcquire () Bool (and (not held) (= pruneEvent Prepare)))
(push)(assert sealed)(assert unguardedAcquire)(assert (not acquireNow))
(check-sat)(get-value (sealed pruneEvent held unguardedAcquire acquireNow))(pop)

(reset)
(set-logic QF_LIA)
; On an orderly HTTP drain, a review reports its usage before its own
; response settles. Other responses can finish on either side of that one.
(declare-const signalAt Int)(declare-const usageAt Int)(declare-const settledAt Int)(declare-const otherLast Int)
(assert (and (<= signalAt usageAt) (< usageAt settledAt)))
(define-fun drainedAt () Int (ite (> settledAt otherLast) settledAt otherLast))
(declare-const detachAt Int)(declare-const databaseCloseAt Int)
(assert (and (<= drainedAt detachAt) (<= detachAt databaseCloseAt)))
(define-fun canRecord ((t Int) (detach Int)) Bool (and (< t detach) (< t databaseCloseAt)))
(push)(assert (not (canRecord usageAt detachAt)))(check-sat)(pop)
(push)(assert (canRecord databaseCloseAt detachAt))(check-sat)(pop)
(push)(assert (and (canRecord usageAt detachAt) (not (canRecord usageAt signalAt))))
(check-sat)(get-value (signalAt usageAt settledAt drainedAt detachAt))(pop)
