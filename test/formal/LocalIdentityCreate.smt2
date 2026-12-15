; Local KVM initialization. 0 absent, 1 valid matching bytes, 2 other
; regular bytes, 3 a non-file. A winner may arrive between a missing
; lstat and exclusive publication. Assume ordinary filesystem semantics,
; a stable parent, and no replacement after that operation. This describes
; identity-file preservation, not signature checks or guest admission.
(set-logic QF_LIA)
(declare-const initial Int)
(declare-const race Int)
(declare-const expectedValid Bool)
(declare-const ioFailure Bool)
(assert (and (<= 0 initial) (<= initial 3) (<= 0 race) (<= race 3)))
(assert (=> (distinct initial 0) (= race 0)))
(define-fun atPublish () Int (ite (= initial 0) race initial))
(define-fun attempts () Bool (and expectedValid (= initial 0)))
(define-fun created () Bool (and attempts (= atPublish 0) (not ioFailure)))
(define-fun visible () Int (ite created 1 atPublish))
(define-fun proceeds () Bool (and expectedValid (not ioFailure) (= visible 1)))
; Replacement could erase a different existing or concurrently created ID.
(define-fun repaired () Int (ite (and expectedValid (not ioFailure) (distinct atPublish 1)) 1 atPublish))

(echo "01 An existing identity retains its original file class and is never published over")
(push)
(assert (and (distinct initial 0) (or created (distinct visible initial))))
(check-sat)
(pop)

(echo "02 An exclusive creation loser cannot overwrite the winning entry")
(push)
(assert (and (distinct race 0) (or created (distinct visible race))))
(check-sat)
(pop)

(echo "03 A failed validation or I/O error cannot publish or advance")
(push)
(assert (and (or (not expectedValid) ioFailure) (or created proceeds)))
(check-sat)
(pop)

(echo "04 A mismatching or non-file winner cannot be accepted")
(push)
(assert (and (>= atPublish 2) proceeds))
(check-sat)
(pop)

(echo "05 With a valid expected value and no competitor the result is successful")
(push)
(assert (and expectedValid (not ioFailure) (= atPublish 0) (or (not created) (not proceeds))))
(check-sat)
(pop)

(echo "06 A matching concurrent winner can be used without a second write")
(push)
(assert (and (= race 1) proceeds (not created)))
(check-sat)
(get-value (initial race visible created proceeds))
(pop)

(echo "07 Replacing a different local file would erase its original identity")
(push)
(assert (and (= initial 2) (distinct repaired visible)))
(check-sat)
(get-value (initial race repaired visible proceeds))
(pop)

(echo "08 A preflight absence check alone misses a concurrent creator")
(push)
(assert (and attempts (= race 2) (distinct repaired visible)))
(check-sat)
(get-value (initial race repaired visible proceeds))
(pop)
