; Snapshot at capture, then one synchronous send per ready viewer. A client
; object is a fresh generation even when its socket is reattached. A thrown
; send can leave a partial frame on that socket, which is then retired.
(set-logic QF_LIA)
(declare-const captured Int)
(declare-const attached Int)
(declare-const live Bool)
(declare-const writable Bool)
(declare-const buffered Bool)
(declare-const smooth Bool)
(declare-const encodedSmooth Bool)
(declare-const priorFailure Bool)
(define-fun eligible () Bool (and live writable (not buffered) (or (not smooth) encodedSmooth)))
(define-fun legacy () Bool (and eligible (not priorFailure)))
(define-fun deliver () Bool (and eligible (= captured attached)))
; Old membership by socket could send an outdated capture to a new client.
(push)(assert legacy)(assert (distinct captured attached))
(check-sat)(get-value (captured attached legacy deliver))(pop)
(push)(assert deliver)(assert (distinct captured attached))(check-sat)(pop)
; The old loop also stranded a healthy viewer after another send failed.
(push)(assert priorFailure)(assert deliver)(assert (not legacy))
(check-sat)(get-value (priorFailure legacy deliver))(pop)
(push)(assert (= captured attached))(assert eligible)(assert (not deliver))(check-sat)(pop)
(push)(assert deliver)(assert (or buffered (not live) (and smooth (not encodedSmooth))))(check-sat)(pop)

; Induction over the viewers of one frame. A cache entry counts as one
; serialization. The only possible qualities are native and smooth.
(declare-const seenNative Bool)
(declare-const seenSmooth Bool)
(declare-const writes Int)
(define-fun bit ((flag Bool)) Int (ite flag 1 0))
(define-fun total ((a Bool) (b Bool)) Int (+ (bit a) (bit b)))
(define-fun nextNative () Bool (or seenNative (and deliver (not smooth))))
(define-fun nextSmooth () Bool (or seenSmooth (and deliver smooth)))
(define-fun miss () Bool (and deliver (not (ite smooth seenSmooth seenNative))))
(define-fun after () Int (+ writes (bit miss)))
(push)(assert (distinct (total false false) 0))(check-sat)(pop)
(assert (= writes (total seenNative seenSmooth)))
(push)(assert (distinct after (total nextNative nextSmooth)))(check-sat)(pop)
(push)(assert (> after 2))(check-sat)(pop)
(push)(assert buffered)(assert (distinct writes after))(check-sat)(pop)
(push)(assert (= after 2))(assert miss)(check-sat)(get-value (seenNative seenSmooth smooth after))(pop)

; A navigation can be observed while the viewport read is still pending.
; No intervening capture runs and a failed read always requests a retry.
(declare-const navigated Bool)
(declare-const failed Bool)
(define-fun previousDirty () Bool failed)
(define-fun dirtyAfter () Bool (or failed navigated))
(push)(assert navigated)(assert (not previousDirty))(check-sat)(get-value (navigated previousDirty dirtyAfter))(pop)
(push)(assert navigated)(assert (not dirtyAfter))(check-sat)(pop)
(push)(assert (not navigated))(assert (not failed))(assert dirtyAfter)(check-sat)(pop)
