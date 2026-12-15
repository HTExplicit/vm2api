; Version comparisons are scoped to one controller epoch between bootstraps.
; A sync takes the writer lock before checking the live version. Rejected syncs
; have no side effects. Dispatchers may read the previous or the next snapshot.
(set-logic QF_LIA)
(declare-const initial Int)
(declare-const a Int)
(declare-const b Int)
(assert (and (>= initial 0) (>= a 0) (>= b 0)))
(define-fun accepts ((current Int) (incoming Int)) Bool (> incoming current))
(define-fun publish ((current Int) (incoming Int)) Int
  (ite (accepts current incoming) incoming current))

; A stale decision in the old split check and store permits two writers to
; accept against initial and the slower, lower version to overwrite the higher.
(define-fun splitPublish ((seen Int) (live Int) (incoming Int)) Int
  (ite (accepts seen incoming) incoming live))
(push)
(assert (and (= initial 0) (= a 1) (= b 2)
             (< (splitPublish initial (splitPublish initial initial b) a) b)))
(check-sat)
(pop)

; Monotonicity and exactly one acceptance among repeated copies of a new version.
(push)
(assert (< (publish initial a) initial))
(check-sat)
(pop)
(push)
(assert (accepts (publish initial a) a))
(check-sat)
(pop)
(push)
(assert (and (accepts initial a) (distinct (publish initial a) a)))
(check-sat)
(pop)

; Serializing in either possible order retains the greatest submitted version.
(define-fun afterAB () Int (publish (publish initial a) b))
(define-fun afterBA () Int (publish (publish initial b) a))
(push)
(assert (or (distinct afterAB afterBA) (< afterAB initial) (< afterAB a)
            (< afterAB b) (and (distinct afterAB initial) (distinct afterAB a) (distinct afterAB b))))
(check-sat)
(pop)

; Mainline's database-only cold start publishes version zero only while the
; control plane has not published. Both ways to order the two writers keep
; the authoritative snapshot once the control-plane sync has been accepted.
(define-fun hydrate ((current Int) (authoritative Bool)) Int
  (ite authoritative current 0))
(push)
(assert (> a 0))
(assert (or (distinct (publish (hydrate 0 false) a) a)
            (distinct (hydrate (publish 0 a) true) a)))
(check-sat)
(pop)

; Project the runtime map onto a single arbitrary node. A rejected request
; must neither allocate this node nor update it. In 2.0.183 the allocation
; happened before the check, even for an equal version.
(declare-const present Bool)
(declare-const supplied Bool)
(define-fun eager () Bool (or present supplied))
(define-fun guarded () Bool (or present (and (accepts initial a) supplied)))
(push)
(assert (and (= initial 0) (= a 0) (distinct eager present)))
(check-sat)
(pop)
(push)
(assert (and (not (accepts initial a)) (distinct guarded present)))
(check-sat)
(pop)
(push)
(assert (and (accepts initial a) (distinct guarded eager)))
(check-sat)
(pop)
