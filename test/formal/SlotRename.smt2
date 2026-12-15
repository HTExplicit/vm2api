; Membership of decoded slot-reference lists. An unchanged ID is an identity
; operation even for old rows with a noncanonical spelling.
(set-logic ALL)
(declare-sort Id 0)
(define-sort Members () (Array Id Bool))
(declare-const src Id)(declare-const dst Id)(declare-const x Id)(declare-const old Members)
(define-fun renamed ((s Members)) Members
  (ite (= src dst) s (store (store s src false) dst (or (select s src) (select s dst)))))
(push)(assert (= src dst))(assert (distinct (renamed old) old))(check-sat)(pop)
(push)(assert (distinct src dst))(assert (select (renamed old) src))(check-sat)(pop)
(push)(assert (distinct x src))(assert (distinct x dst))
(assert (distinct (select (renamed old) x) (select old x)))(check-sat)(pop)
(push)(assert (distinct src dst))
(assert (distinct (select (renamed old) dst) (or (select old src) (select old dst))))(check-sat)(pop)
(push)(assert (distinct (renamed (renamed old)) (renamed old)))(check-sat)(pop)
; Deleting the target first loses a self-reference when both names are the same.
(push)(assert (= src dst))(assert (select old src))
(assert (distinct (store old dst false) (renamed old)))(check-sat)(get-value ((select old src)))(pop)
