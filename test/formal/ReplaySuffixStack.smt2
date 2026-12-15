; After the legacy prefix, insertion positions are nonnegative integers
; in nondecreasing order. p is the immutable prefix length. The remaining
; logical suffix is represented in reverse, with its first element at the top.
; Select an arbitrary valid position k and compare one transition to splice.
; The existing strict-cursor proof remains in ResponsesReplayCursor.
(set-logic QF_AUFLIA)
(declare-const p Int)
(declare-const n Int)
(declare-const i Int)
(declare-const j Int)
(declare-const k Int)
(declare-const item Int)
(declare-const skip Bool)
(declare-const prefix (Array Int Int))
(declare-const tail (Array Int Int))
(assert (and (>= p 0) (>= n 0) (>= i p) (>= j i)))
(define-fun len () Int (+ p n))
(define-fun old ((x Int)) Int
  (ite (< x p) (select prefix x) (select tail (- len 1 x))))
(define-fun take () Int (ite (< i len) (- i p) n))
(define-fun pos () Int (+ p take))
(define-fun left () Int (- n take))
(define-fun width () Int (ite skip 0 1))
(define-fun size () Int (+ left width))
(define-fun new-tail () (Array Int Int) (ite skip tail (store tail left item)))
(define-fun splice-at () Int (ite (< i len) i len))
(define-fun splice ((x Int)) Int
  (ite (or skip (< x splice-at)) (old x) (ite (= x splice-at) item (old (- x 1)))))
(define-fun actual ((x Int)) Int
  (ite (< x p) (select prefix x)
    (ite (< x pos) (select tail (- n 1 (- x p))) (select new-tail (- size 1 (- x pos))))))

(echo "01 The stack pops at most the available tail and never moves backwards")
(push)
(assert (or (< take 0) (> take n) (< pos p)))
(check-sat)
(pop)

(echo "02 Insertion clamps to the actual length without padding a sparse position")
(push)
(assert (distinct pos splice-at))
(check-sat)
(pop)

(echo "03 An anonymous comparison examines exactly the next item when present")
(push)
(assert (and (> left 0) (distinct (select tail (- left 1)) (old i))))
(check-sat)
(pop)

(echo "04 An exhausted stack has no item at the requested position")
(push)
(assert (and (= left 0) (< i len)))
(check-sat)
(pop)

(echo "05 The next equal or increasing position never reopens a committed prefix")
(push)
(assert (> pos j))
(check-sat)
(pop)

(echo "06 The stack representation changes the length only on an insertion")
(push)
(assert (distinct (+ pos size) (+ len width)))
(check-sat)
(pop)

(echo "07 A probe cannot distinguish the stack result from sequential splice")
(push)
(assert (and (>= k 0) (< k (+ len width)) (distinct (splice k) (actual k))))
(check-sat)
(pop)

(echo "08 The freshly inserted element is examined first at the same in-range index")
(push)
(assert (and (not skip) (= j i) (< i len) (distinct (actual j) item)))
(check-sat)
(pop)

(echo "09 A second out-of-range insertion is appended after the first")
(push)
(assert (and (not skip) (> i len) (= j i) (< (ite (< j (+ len 1)) j (+ len 1)) (+ len 1))))
(check-sat)
(pop)

(echo "10 Using a strict cursor for a repeated in-range position consumes one item too early")
(push)
(assert (and (= n 2) (= p 0) (= i 0) (= j i) (not skip) (< j (+ pos 1))))
(check-sat)
(get-value (p n i j pos))
(pop)

(echo "11 Permitting the prefix to move past an equal position flips two distinct items")
(push)
(assert (and (= p 0) (= n 1) (= i 0) (= j 0) (not skip) (= item 7) (= (select tail 0) 9) (distinct (actual j) (old j))))
(check-sat)
(get-value (item (old j) (actual j)))
(pop)
