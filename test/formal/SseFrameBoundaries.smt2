; One decoder-output boundary in createSseFrameSplitter. The old prefix
; [0,n) has already been searched and has no complete delimiter. LF LF and
; CR LF CR LF are the only tokens. The array represents arbitrary code units;
; no constraint on the other characters or on the number of earlier writes.
(set-logic QF_AUFLIA)
(declare-const wire (Array Int Int))
(declare-const n Int)(declare-const m Int)(declare-const p Int)(declare-const q Int)
(assert (and (>= n 0) (>= m 0) (>= p 0) (>= q 0)))
(define-fun cr ((i Int)) Bool (= (select wire i) 13))
(define-fun lf ((i Int)) Bool (= (select wire i) 10))
(define-fun two ((i Int)) Bool (and (lf i) (lf (+ i 1))))
(define-fun four ((i Int)) Bool (and (cr i) (lf (+ i 1)) (cr (+ i 2)) (lf (+ i 3))))
(define-fun crosses ((width Int)) Bool (and (< p n) (> (+ p width) n) (<= (+ p width) (+ n m))))
(define-fun keep-start () Int
  (ite (and (> n 0) (or (cr (- n 1)) (lf (- n 1)))) (ite (> n 3) (- n 3) 0) n))

(echo "01 No LF LF that crosses this write begins before the retained suffix")
(push)(assert (and (two p) (crosses 2) (< p keep-start)))(check-sat)(pop)
(echo "02 No CR LF CR LF that crosses this write begins before the retained suffix")
(push)(assert (and (four p) (crosses 4) (< p keep-start)))(check-sat)(pop)
(echo "03 A boundary wholly in the new text is always searchable")
(push)(assert (and (>= p n) (< p keep-start)))(check-sat)(pop)
(echo "04 A retained suffix is at most three units and cannot extend past either end of the old prefix")
(push)(assert (or (< keep-start 0) (> keep-start n) (> (- n keep-start) 3)))(check-sat)(pop)
(echo "05 No shorter delimiter starting later can finish before the first CR LF CR LF")
(push)(assert (and (four p) (two q) (> q p) (< (+ q 2) (+ p 4))))(check-sat)(pop)
(echo "06 The same start cannot select both delimiter widths")
(push)(assert (and (two p) (four p)))(check-sat)(pop)
(echo "07 Keeping only two prior characters loses CR LF CR | LF")
(push)(assert (and (= p 0) (= n 3) (= m 1) (four p) (crosses 4) (< p (- n 2))))
(check-sat)(get-value (n m p keep-start))(pop)
(echo "08 LF CR LF is a blank line for a mixed-line-ending reader but no Gemini delimiter")
(push)(assert (and (= p 0) (lf 0) (cr 1) (lf 2) (not (two 0)) (not (two 1)) (not (four 0))))
(check-sat)(get-value ((select wire 0) (select wire 1) (select wire 2)))(pop)
