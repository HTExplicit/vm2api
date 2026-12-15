; The manifest accepts nonnegative decimal components. Missing tails
; denote zero. Digits are compared after trimming leading zeros.
(set-logic ALL)
; For unequal digit counts some power of ten separates both magnitudes.
; This also covers zero versus any multi-digit value.
(declare-const short Int)
(declare-const long Int)
(declare-const separator Int)
(assert (and (<= 0 short) (< short separator) (<= separator long)))
(push)(assert (>= short long))(check-sat)(pop)
; Equal length decimals: factor out the shared prefix. At the first
; difference, the suffix is smaller than the place value of that digit.
(declare-const place Int)
(declare-const x Int)
(declare-const y Int)
(declare-const u Int)
(declare-const v Int)
(assert (and (> place 0) (<= 0 x) (< x y) (<= y 9) (<= 0 u) (< u place) (<= 0 v) (< v place)))
(push)(assert (>= (+ (* x place) u) (+ (* y place) v)))(check-sat)(pop)
; The old binary64 conversion rounds these two different integers to one value.
(define-fun prev () Int 9007199254740992)
(define-fun newer () Int (+ prev 1))
(define-fun binary64 ((n Int)) (_ FloatingPoint 11 53) ((_ to_fp 11 53) RNE (to_real n)))
(push)(assert (> newer prev))(assert (fp.eq (binary64 prev) (binary64 newer)))
(check-sat)(get-value (prev newer (binary64 prev) (binary64 newer)))(pop)
; Order is offered relative to installed. Assume compatible SDK, a
; successful check and installed version metadata. A missing build is
; treated as needing an update at equal version.
(declare-const version Int)
(declare-const build Int)
(declare-const retry Bool)
(declare-const changed Bool)
(declare-datatypes () ((Decision keep retryInstall update components current)))
(define-fun order () Int (ite (= version 0) build version))
(define-fun result () Decision
  (ite (< order 0) keep
    (ite retry retryInstall (ite (> order 0) update (ite changed components current)))))
(push)(assert (or (< version 0) (and (= version 0) (< build 0))))
(assert (distinct result keep))(check-sat)(pop)
(push)(assert (= result current))
(assert (or (distinct version 0) (distinct build 0) retry changed))(check-sat)(pop)
(push)(assert (> version 0))(assert (< build 0))(assert (not retry))
(assert (distinct result update))(check-sat)(pop)
(push)(assert (< version 0))(assert retry)(assert (= result keep))
(check-sat)(get-value (version build retry result))(pop)
