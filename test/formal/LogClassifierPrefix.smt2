; Induction over the ordered projection. s is the number of rejected
; observations so far. The first visible rank g (zero-based) may be n.
; The projected classifier must agree with the full classifier at each
; consumed rank. This is tested against real rows, not derived from SQL.
(set-logic QF_LIA)
(declare-const n Int)
(declare-const g Int)
(declare-const s Int)
(declare-const later Bool)
(declare-const incompleteProjectionKeeps Bool)
(assert (and (<= 0 g) (<= g n) (<= 0 s) (<= s n)))
(define-fun keep () Bool (or (= s g) (and (> s g) later)))
(define-fun advance () Bool (and (< s n) (not keep)))
(define-fun next () Int (ite advance (+ s 1) s))

(echo "01 Base case starts before or at the first visible rank")
(push)
(assert (> 0 g))
(check-sat)
(pop)

(echo "02 The prefix invariant survives an arbitrary step")
(push)
(assert (and (<= s g) (> next g)))
(check-sat)
(pop)

(echo "03 Every nonterminal iteration strictly decreases remaining work")
(push)
(assert (and (< s g) (>= (- n next) (- n s))))
(check-sat)
(pop)

(echo "04 A reachable stop has exactly the reference cursor")
(push)
(assert (and (<= s g) (not advance) (not (= s g))))
(check-sat)
(pop)

(echo "05 No further row is required at the end of the sequence")
(push)
(assert (and (= s n) advance))
(check-sat)
(pop)

(echo "06 Skipping one rejected row after a visible gap is unsound")
(push)
(assert (and (= g 0) (= s 1) (= n 2) advance))
(check-sat)
(get-value (s g n later next))
(pop)

(echo "07 A projection omitting a decisive field may skip the first visible rank")
(push)
(assert (and (= n 1) (= s 0) keep (not incompleteProjectionKeeps)))
(check-sat)
(get-value (n s g keep incompleteProjectionKeeps))
(pop)
