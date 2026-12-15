; A page can use no decision, a bound decision, or the four suppression scans.
; The remaining predicates occur in a fixed order. The cursor alternatives
; are absent, clock only, or a clock (ordinary/raw) with one of three tails.
; Parameter values never enter the string. The executable property exercises
; every combination against prepared statements in the frozen SQLite schema.
(set-logic QF_SLIA)
(declare-const d Int)
(declare-const c Bool)
(declare-const h Bool)
(declare-const k Int)
(declare-const e Int)
(declare-const f Bool)
(declare-const g Bool)
(declare-const j Int)
(assert (and (<= 0 d 2) (<= 0 e 2) (<= 0 k 7) (<= 0 j 7)))

(define-fun addTerm ((s String) (term String)) String
  (str.++ s (ite (= s "") "WHERE " " AND ") term))
(define-fun cursor ((form Int)) String
  (ite (= form 1) "created_at < ?"
    (str.++ "(created_at, id IS NOT NULL, ifnull(id, rowid)) < ("
      (ite (>= form 5) "CAST(? AS TEXT)" "?")
      (ite (or (= form 4) (= form 7)) ", 0, CAST(? AS INTEGER))"
        (ite (or (= form 3) (= form 6)) ", 1, CAST(? AS TEXT))" ", 1, ?)")))))
(define-fun predicates ((mode Int) (cat Bool) (chan Bool) (form Int)) String
  (let ((a (ite (= mode 1) "WHERE decision = ?" "")))
    (let ((b (ite cat (addTerm a "category = ?") a)))
      (let ((p (ite chan (addTerm b "channel = ?") b)))
        (ite (= form 0) p (addTerm p (cursor form)))))))
(define-fun shape ((mode Int) (cat Bool) (chan Bool) (form Int)) String
  (str.++ (ite (= mode 2) "suppressed " "") (predicates mode cat chan form)))
(define-fun rank ((mode Int) (cat Bool) (chan Bool) (form Int)) Int
  (+ (* mode 32) (ite cat 16 0) (ite chan 8 0) form))
(define-fun slots ((mode Int) (cat Bool) (chan Bool) (form Int)) Int
  (let ((args (+ (ite (= mode 1) 1 0) (ite cat 1 0) (ite chan 1 0)
                 (ite (= form 0) 0 (ite (= form 1) 1 2)))))
    (+ 1 (ite (= mode 2) (* 4 args) args))))
(define-fun different () Bool
  (or (distinct d e) (distinct c f) (distinct h g) (distinct k j)))

(echo "01 Every rank lies in the 96 element index set")
(push)
(assert (not (<= 0 (rank d c h k) 95)))
(check-sat)
(pop)
(echo "02 Distinct forms have distinct ranks")
(push)
(assert different)
(assert (= (rank d c h k) (rank e f g j)))
(check-sat)
(pop)
(echo "03 A template key uniquely determines all four choices")
(push)
(assert different)
(assert (= (shape d c h k) (shape e f g j)))
(check-sat)
(pop)
(echo "04 One limit plus the repeated filters and cursor use at most 17 slots")
(push)
(assert (not (<= 1 (slots d c h k) 17)))
(check-sat)
(pop)
(echo "05 Dropping the suppression marker can reuse SQL with the wrong bindings")
(push)
(assert (and (= d 0) (= e 2) c (not h) (= k 0)))
(assert (= (predicates d c h k) (predicates e c h k)))
(assert (distinct (slots d c h k) (slots e c h k)))
(check-sat)
(get-value ((predicates d c h k) (slots d c h k) (slots e c h k)))
(pop)
(echo "06 The same arity can require different SQLite storage classes")
(push)
(assert (and (= k 2) (= j 3) (= d 0) (not c) (not h)))
(assert (= (slots d c h k) (slots d c h j)))
(assert (distinct (shape d c h k) (shape d c h j)))
(check-sat)
(get-value ((shape d c h k) (shape d c h j)))
(pop)
