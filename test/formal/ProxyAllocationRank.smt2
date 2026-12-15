
; Arbitrary eligible rows. f=1 denotes an allowed platform fallback, h is
; 0=ok, 1=unknown, 2=other allowed. The limit is a positive integer.
; Multiplication by a small bounded tier is expanded into a linear term.
(set-logic QF_LIA)
(declare-const capacity Int)
(assert (and (>= capacity 1) (<= capacity 32)))
(define-fun valid ((f Int) (h Int) (n Int)) Bool
  (and (<= 0 f) (<= f 1) (<= 0 h) (<= h 2) (<= 0 n) (< n capacity)))
(define-fun score ((f Int) (h Int) (n Int)) Int
  (+ (ite (= f 1) (* 3 capacity) 0)
     (ite (= h 0) 0 (ite (= h 1) capacity (* 2 capacity))) n))
(define-fun lex ((f Int) (h Int) (n Int) (g Int) (j Int) (m Int)) Bool
  (or (< f g) (and (= f g) (or (< h j) (and (= h j) (< n m))))))
(declare-const f Int)(declare-const h Int)(declare-const n Int)
(declare-const g Int)(declare-const j Int)(declare-const m Int)
(assert (valid f h n))(assert (valid g j m))
(define-fun a () Int (score f h n))
(define-fun b () Int (score g j m))
(define-fun chosen () Int (ite (< b a) b a))
; c is any earlier value from a prefix whose minimum is a.
(declare-const c Int)(assert (<= a c))

(echo "01 Numeric rank is equivalent to owner class, health then load")
(push)
(assert (distinct (< a b) (lex f h n g j m)))
(check-sat)
(pop)

(echo "02 Distinct eligible tuples cannot collide")
(push)
(assert (and (= a b) (or (distinct f g) (distinct h j) (distinct n m))))
(check-sat)
(pop)

(echo "03 The prefix minimum remains minimal after another candidate")
(push)
(assert (or (> chosen b) (> chosen c)))
(check-sat)
(pop)

(echo "04 A tie never evicts the earlier row")
(push)
(assert (and (= f g) (= h j) (= n m) (< b a)))
(check-sat)
(pop)

(echo "05 An owned row always outranks a platform fallback")
(push)
(assert (and (= f 0) (= g 1) (>= a b)))
(check-sat)
(pop)

(echo "06 A multiplier of two would collide across ownership classes")
(push)
(assert (and (= f 0) (= g 1) (= h 2) (= j 0) (= n m) (= a (- b capacity))))
(check-sat)
(get-value (f g h j n m capacity a b))
(pop)

(echo "07 Ranking by load first can discard the healthier row")
(push)
(assert (and (= f g) (< h j) (> n m) (< a b)))
(check-sat)
(get-value (f g h j n m a b))
(pop)
