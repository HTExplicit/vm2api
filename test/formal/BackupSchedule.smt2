; Finite backup histories with integral millisecond timestamps.
; Empty is separate from success at the epoch. Durations are positive.
(set-logic ALL)
(declare-datatypes () ((Latest Empty (Saved (stamp Int)))))
(define-fun newer ((a Latest) (b Latest)) Latest
  (ite ((_ is Empty) a) b (ite ((_ is Empty) b) a (ite (>= (stamp a) (stamp b)) a b))))
(define-fun observe ((a Latest) (ok Bool) (t Int)) Latest (ite ok (newer a (Saved t)) a))
(declare-const a Latest)(declare-const b Latest)(declare-const c Latest)
(declare-const t Int)(declare-const now Int)(declare-const span Int)
(declare-const enabled Bool)(declare-const busy Bool)
(assert (> span 0))
; Associativity and the empty identity extend the maximum over arbitrary finite histories.
(push)(assert (or (distinct (newer a (newer b c)) (newer (newer a b) c))
                  (distinct (newer a Empty) a) (distinct (newer Empty a) a)))(check-sat)(pop)
; Neither failing again nor replaying one success changes the maximum after the first observation.
(push)(assert (or (distinct (observe a false t) a)
                  (distinct (observe (observe a true t) true t) (observe a true t))))(check-sat)(pop)
(define-fun ready ((x Latest)) Bool (or ((_ is Empty) x) (>= now (+ (stamp x) span))))
(define-fun shown ((x Latest)) Int (ite (ready x) now (+ (stamp x) span)))
; For an enabled, idle schedule the shown time equals now exactly when a run is due.
(push)(assert enabled)(assert (not busy))
(assert (distinct (and enabled (not busy) (ready a)) (= (shown a) now)))(check-sat)(pop)
; Publishing another success at any timestamp cannot move the displayed deadline earlier.
(push)(assert (< (shown (observe a true t)) (shown a)))(check-sat)(pop)
; One success followed by 200 newer failures disappears from a latest-200-row scan.
(declare-const newerFailures Int)
(push)(assert (= newerFailures 200))(assert (= a (Saved t)))(assert (<= t now))(assert (< now (+ t span)))
(assert (distinct (ready a) (ready (ite (>= newerFailures 200) Empty a))))
(check-sat)(get-value (newerFailures t now span))(pop)
; Independent config reads may disagree even if the successful backup is unchanged.
(declare-const nextEnabled Bool)
(push)(assert (distinct enabled nextEnabled))(check-sat)(get-value (enabled nextEnabled))(pop)
