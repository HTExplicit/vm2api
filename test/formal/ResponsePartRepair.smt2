; For each distinct nonnegative repair index i in ascending order, c and p
; count the consumed original parts and emitted result parts. The invariant
; is 0 <= c <= min(n,i) and c <= p. A placeholder is an eligible originally
; empty text part. All other eligible indices insert before the remaining
; suffix. orig is an arbitrary array of identities (including annotations).
(set-logic QF_AUFLIA)
(declare-const orig (Array Int Int))
(declare-const n Int)
(declare-const i Int)
(declare-const j Int)
(declare-const c Int)
(declare-const p Int)
(declare-const k Int)
(declare-const slot Bool)
(assert (and (>= n 0) (>= c 0) (<= c n) (<= c i) (<= c p) (> j i)))
(assert (=> slot (< i n)))
(define-fun remaining () Int (- n c))
(define-fun demand () Int (ite (> i p) (- i p) 0))
(define-fun copied () Int (ite slot (- i c) (ite (< demand remaining) demand remaining)))
(define-fun at () Int (+ p copied))
(define-fun end () Int (+ c copied))
(define-fun new-c () Int (+ end (ite slot 1 0)))
(define-fun new-p () Int (+ at 1))
(define-fun next-length () Int (+ new-p (- n new-c)))
(define-fun old-length () Int (+ p remaining))
; An independent splice oracle locates an original placeholder by identity.
; For inserts the already-emitted prefix is immutable, even after a shift.
(define-fun reference-pos () Int
  (ite slot (+ p (- i c)) (ite (< i p) p (ite (< i old-length) i old-length))))
(define-fun where ((x Int)) Int
  (ite (< x new-c) (+ p (- x c)) (+ new-p (- x new-c))))
(define-fun original-at ((x Int)) Int
  (ite (< x new-p) (select orig (+ c (- x p))) (select orig (+ new-c (- x new-p)))))

(echo "01 The processed prefix never consumes an original twice or overruns input")
(push)
(assert (or (< new-c c) (> new-c n) (< new-p new-c) (> new-c j)))
(check-sat)
(pop)

(echo "02 Each transition produces exactly one repaired part and costs at most the unconsumed suffix")
(push)
(assert (or (< copied 0) (> copied remaining) (distinct (- new-p p) (+ copied 1))))
(check-sat)
(pop)

(echo "03 The cursor selects the same position as the identity-based splice oracle")
(push)
(assert (distinct at reference-pos))
(check-sat)
(pop)

(echo "04 Only a placeholder consumes an original at the repair point")
(push)
(assert (or (and slot (distinct end i)) (and (not slot) (distinct end new-c))))
(check-sat)
(pop)

(echo "05 A placeholder retains its own original identity and annotation")
(push)
(assert (and slot (distinct (original-at at) (select orig i))))
(check-sat)
(pop)

(echo "06 An insertion cannot overwrite any original part")
(push)
(assert (and (not slot) (<= c k) (< k n) (= (where k) at)))
(check-sat)
(pop)

(echo "07 Every outstanding original survives with the same identity and within bounds")
(push)
(assert (and (<= c k) (< k n) (or (< (where k) p) (>= (where k) next-length) (distinct (original-at (where k)) (select orig k)))))
(check-sat)
(pop)

(echo "08 Adjacent originals remain ordered even across a repair")
(push)
(assert (and (<= c k) (< (+ k 1) n) (>= (where k) (where (+ k 1)))))
(check-sat)
(pop)

(echo "09 The result grows by one only for insertions")
(push)
(assert (distinct next-length (+ old-length (ite slot 0 1))))
(check-sat)
(pop)

(echo "10 A sparse index cannot pad the result up to the wire position")
(push)
(assert (and (>= i old-length) (distinct at old-length)))
(check-sat)
(pop)

(echo "11 Legacy replacement at the shifted wire index overwrites an unrelated completed part")
(push)
(assert (and (= n 2) (= p 1) (= c 0) (= i 2) (not slot) (= k 1) (= i (+ p (- k c))) (distinct (where k) i)))
(check-sat)
(get-value (n p c i k at (where k)))
(pop)

(echo "12 Inserting before a shifted placeholder strands its annotations at the wrong index")
(push)
(assert (and (= n 2) (= p 1) (= c 0) (= i 1) slot (distinct at i)))
(check-sat)
(get-value (n p c i at new-c new-p))
(pop)
