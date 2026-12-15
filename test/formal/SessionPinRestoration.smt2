; e304cb0a9, scheduler-core engine acquire/commit, non-affinity-first requests.
; One session with an unexpired pin. No sticky reset, pool edit, competing
; commit or eviction. A selected stand-in succeeds while home is cooling down.
; n counts completed loans. The first is ranked; later turns hit the stand-in.
; A recovered home is admissible and session selection uses the retained pin.
; These are transition obligations, not a proof of Rust scheduling or liveness.
(set-logic QF_LIA)
(declare-const home Int)
(declare-const backup Int)
(declare-const pin Int)
(declare-const n Int)
(declare-const borrow Bool)
(assert (distinct home backup))
(assert (>= n 0))
(define-fun commit ((prior Int) (choice Int) (keep Bool)) Int
  (ite keep prior choice))
(define-fun rankedKeep ((stoodIn Bool) (affinityFirst Bool)) Bool
  (or borrow (and stoodIn (not affinityFirst))))
(define-fun hitKeep ((affinityFirst Bool)) Bool
  (or borrow (not affinityFirst)))
(define-fun step ((prior Int) (loans Int) (old Bool)) Int
  (commit prior backup (ite (= loans 0) (rankedKeep true false)
                          (ite old borrow (hitKeep false)))))
(define-fun recover ((retained Int)) Int
  (ite (= retained home) home backup))

(echo "01 Base: a committed primary owns the initial pin")
(push)
(assert (distinct (commit pin home false) home))
(check-sat)
(pop)

(echo "02 First ranked loan preserves the primary without an explicit borrow flag")
(push)
(assert (and (not borrow) (distinct (step home 0 false) home)))
(check-sat)
(pop)

(echo "03 Induction: the next loan preserves a home pin for any count and either borrow flag")
(push)
(assert (and (= pin home) (distinct (step pin n false) home)))
(check-sat)
(pop)

(echo "04 Recovery after zero loans selects home")
(push)
(assert (distinct (recover (commit pin home false)) home))
(check-sat)
(pop)

(echo "05 Recovery after an inductive step selects home")
(push)
(assert (and (= pin home) (distinct (recover (step pin n false)) home)))
(check-sat)
(pop)

(echo "06 Old implementation cannot lose the pin on just the first ranked loan")
(push)
(assert (distinct (step home 0 true) home))
(check-sat)
(pop)

(echo "07 Old hit guard loses the pin on loan two and recovery picks backup")
(push)
(assert (and (= home 1) (= backup 2) (= n 1) (not borrow) (= pin (step home 0 true)) (distinct (recover (step pin n true)) home)))
(check-sat)
(get-value (home backup n borrow pin (step pin n true) (recover (step pin n true))))
(pop)

(echo "08 Explicit borrow already preserved the old hit path")
(push)
(assert (and borrow (> n 0) (distinct (step home n true) home)))
(check-sat)
(pop)

(echo "09 Outside the premise an ordinary unprotected commit can rebind")
(push)
(assert (and (not borrow) (distinct (commit home backup (rankedKeep false false)) home)))
(check-sat)
(get-value (home backup borrow (commit home backup (rankedKeep false false))))
(pop)
