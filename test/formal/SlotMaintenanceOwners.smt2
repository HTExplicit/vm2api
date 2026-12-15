; One slot, independent owners. An owner is unique per operation, and
; holding an already registered owner again is an idempotent retry.
(set-logic ALL)
(declare-sort Owner 0)
(define-sort Owners () (Array Owner Bool))
(define-fun none () Owners ((as const Owners) false))
(declare-const a Owner)(declare-const b Owner)
(declare-const held Owners)
(define-fun take ((h Owners) (id Owner)) Owners (store h id true))
(define-fun release ((h Owners) (id Owner)) Owners (store h id false))
(define-fun other ((h Owners) (id Owner)) Bool (distinct (release h id) none))
; No other owner's bit changes. This holds inductively for any sequence of
; acquisitions and releases by other owners.
(push)(assert (distinct a b))
(assert (or (distinct (select (release held a) b) (select held b))
            (distinct (select (take held a) b) (select held b))))(check-sat)(pop)
(push)(assert (or (distinct (take (take held a) a) (take held a))
                  (distinct (release (release held a) a) (release held a))))(check-sat)(pop)
; Completing independent operations in either order returns the same state.
(push)(assert (distinct (release (release held a) b) (release (release held b) a)))(check-sat)(pop)
(push)(assert (not (select held a)))
(assert (distinct (release (take held a) a) held))(check-sat)(pop)
; A single shared bit (or a reused owner) forgets a nested operation.
(push)(assert (distinct a b))
(assert (= (release (take (take none a) a) a) none))
(assert (distinct (release (take (take none a) b) a) none))
(check-sat)(get-value ((= a b) (select (release (take (take none a) b) a) b)))(pop)
; The final observation is immediately before powerOn. An operator can take
; ownership during inspection or while a running probe drains.
(declare-const afterInspect Owners)(declare-const afterDrain Owners)
(define-fun admit () Bool (and (= held none) (= afterInspect none) (not (other afterDrain a))))
(push)(assert (distinct a b))(assert (select afterDrain b))(assert admit)(check-sat)(pop)
(push)(assert (= held none))(assert (= afterInspect none))(assert (= afterDrain (take none a)))
(assert (not admit))(check-sat)(pop)
; Checking only before the waits would allow this competing owner through.
(push)(assert (distinct a b))(assert (= held none))(assert (= afterInspect none))
(assert (= afterDrain (take (take none a) b)))(assert (not admit))
(check-sat)(get-value ((select afterDrain b) admit))(pop)
