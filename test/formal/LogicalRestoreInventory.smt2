; An ordered archive declares its tables. A legacy archive can supply headers
; without a declaration. Model the inventory and the atomic database transaction.
(set-logic ALL)
(declare-sort Table 0)
(define-sort Names () (Array Table Bool))
(define-fun empty () Names ((as const Names) false))
(declare-const required Names)
(declare-const seen Names)
(declare-const name Table)
(declare-const other Table)
(define-fun missing ((need Names) (have Names) (t Table)) Bool
  (and (select need t) (not (select have t))))
(define-fun complete ((need Names) (have Names)) Bool
  (forall ((t Table)) (not (missing need have t))))
; A header discharges precisely its own obligation, including across empty tables.
(push)
(assert (or (missing required (store seen name true) name)
  (and (distinct name other)
       (distinct (missing required seen other) (missing required (store seen name true) other)))))
(check-sat)(pop)
(declare-const declared Bool)
(declare-const streamOK Bool)
(declare-const rowsHaveHeaders Bool)
(define-fun publish () Bool
  (and streamOK rowsHaveHeaders (complete required seen) (or declared (distinct seen empty))))
(declare-const before Int)
(declare-const restored Int)
(define-fun visible () Int (ite publish restored before))
; A gzip failure or missing header rolls the transaction back even after rows were staged.
(push)(assert (or (not streamOK) (missing required seen name) (not rowsHaveHeaders)))
(assert (distinct visible before))(check-sat)(pop)
; A headerless legacy stream cannot clear live data. The old EOF-only rule could.
(push)(assert (not declared))(assert (= seen empty))(assert (distinct visible before))(check-sat)(pop)
(push)(assert streamOK)(assert (not declared))(assert (= seen empty))(assert (distinct before restored))
(assert (distinct (ite streamOK restored before) visible))(check-sat)(get-value (before restored))(pop)
; An explicit empty inventory remains a legitimate complete archive.
(push)(assert declared)(assert streamOK)(assert rowsHaveHeaders)(assert (= required empty))
(assert (= seen empty))(assert (not publish))(check-sat)(pop)
