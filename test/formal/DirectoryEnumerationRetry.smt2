; schedulerVmReaders records the generation before enumeration. Both the
; full reader and the incremental reader may return an empty result after
; an I/O failure. Generation is an exact integer here. Directory metadata
; is fixed across attempts and no other writer is required to make progress.
; A successful retry enumerates every stable file, including the requested
; canonical record when one exists. Descriptor reads are modeled separately.
(set-logic QF_LIA)
(declare-const generation Int)
(declare-const cached Int)
(declare-const failures Int)
(declare-const previousHit Bool)
(declare-const present Bool)
(declare-const refresh Bool)
(assert (and (>= generation 0) (>= failures 0)))
(define-fun scan () Bool (or refresh (distinct cached generation)))
(define-fun failed () Bool (and scan (> failures 0)))
(define-fun visible () Bool (ite scan (and (not failed) present) previousHit))
(define-fun saved () Int (ite scan generation cached))
(define-fun after () Int (+ generation (ite failed 1 0)))
(define-fun left () Int (- failures (ite failed 1 0)))
(define-fun nextScan () Bool (distinct after saved))
(define-fun nextHit () Bool (ite nextScan (and (= left 0) present) visible))
(define-fun oldHit () Bool (ite (distinct generation saved) (and (= left 0) present) visible))

(echo "01 A failed scan cannot certify an empty directory on the next access")
(push)
(assert (and failed (not nextScan)))
(check-sat)
(pop)

(echo "02 Another failed scan strictly decreases a finite failure budget without underflow")
(push)
(assert (and failed (or (< left 0) (>= left failures))))
(check-sat)
(pop)

(echo "03 If the last failure was consumed the next access sees the stable answer")
(push)
(assert (and failed (= failures 1) (distinct nextHit present)))
(check-sat)
(pop)

(echo "04 A successful scan is reusable and reports the stable answer")
(push)
(assert (and scan (not failed) (or nextScan (distinct visible present))))
(check-sat)
(pop)

(echo "05 An existing valid cache hit does no unnecessary scan")
(push)
(assert (and (not refresh) (= cached generation) previousHit (or scan (not visible))))
(check-sat)
(pop)

(echo "06 Without invalidation a failed direct lookup can hide a present record")
(push)
(assert (and (not refresh) failed present (not oldHit) nextHit))
(check-sat)
(get-value (cached generation failures saved after visible oldHit nextHit))
(pop)

(echo "07 An interrupted full refresh can poison a subsequent direct lookup too")
(push)
(assert (and refresh failed present (not oldHit) nextHit))
(check-sat)
(get-value (cached generation failures saved after visible oldHit nextHit))
(pop)
