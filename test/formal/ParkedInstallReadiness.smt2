; One slot after an unsuccessful restart with its health penalty set.
; A series of package-only installs does not start the slot. A separate
; explicit running intent with verified health can recover it. No claim
; about interrupted rollback or the truth of health probes.
(set-logic QF_LIA)
(declare-const running Bool)
(declare-const blocked Bool)
(declare-const ready Bool)
(declare-const success Bool)
(declare-const manualOff Bool)
(declare-const permission Bool)
(define-fun observed ((wasRunning Bool)) Bool (and wasRunning success ready))
(define-fun nextStatus ((wasRunning Bool)) Bool (observed wasRunning))
(define-fun nextHealth ((wasRunning Bool) (prior Bool)) Bool (and prior (not (observed wasRunning))))
(define-fun eligible () Bool (and (nextStatus running) (not (nextHealth running blocked)) (not manualOff) permission))

(echo "01 A stopped slot is a fixed point of another package-only installation")
(push)
(assert (and (not running) (or (nextStatus running) (distinct (nextHealth running blocked) blocked))))
(check-sat)
(pop)

(echo "02 An unsuccessful restart with a health penalty cannot clear it")
(push)
(assert (and running blocked (or (not success) (not ready)) (not (nextHealth running blocked))))
(check-sat)
(pop)

(echo "03 A still-parked repeated installation cannot clear the penalty")
(push)
(assert (and blocked (not (nextStatus running)) (not (nextHealth (nextStatus running) (nextHealth running blocked)))))
(check-sat)
(pop)

(echo "04 Manual stop and a missing permission both prevent scheduling")
(push)
(assert (and (or manualOff (not permission)) eligible))
(check-sat)
(pop)

(echo "05 Clearing health just because file installation succeeded could reopen a stopped slot")
(push)
(assert (and (not running) blocked success (nextHealth running blocked)))
(check-sat)
(get-value (running success (nextHealth running blocked)))
(pop)

(echo "06 A new explicit running intent with verified health allows recovery")
(push)
(assert (and running blocked eligible))
(check-sat)
(get-value (success ready blocked manualOff permission))
(pop)
