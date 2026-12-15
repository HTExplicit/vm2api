
; A missing node-local record is inserted after the last local row. Input
; is stable across preview and commit. Both use a strict first-minimum fold.
; Each side of the insertion is represented by its earliest minimum and
; position; sentinel rank 192 is above every possible eligible rank.
(set-logic QF_LIA)
(declare-const left Int)(declare-const right Int)(declare-const fresh Int)
(declare-const enabled Bool)(declare-const present Bool)(declare-const remote Bool)
(declare-const fallback Bool)(declare-const owned Bool)(declare-const cap Int)
(assert (and (<= 0 left) (<= left 192) (<= 0 right) (<= right 192)))
(assert (and (<= 1 cap) (<= cap 32)))
(define-fun materialize () Bool (and enabled remote (not present)))
(assert (= fresh (ite (not owned) 0 (ite fallback (* 3 cap) 192))))
(define-fun simulated () Int (ite materialize fresh 192))
; 1=earlier row, 2=inserted row, 3=later row, 0=none.
(define-fun preview () Int
  (ite (and (< left 192) (<= left simulated) (<= left right)) 1
       (ite (and (< simulated 192) (<= simulated right)) 2 (ite (< right 192) 3 0))))
(define-fun second () Int (ite (and materialize (< fresh left)) fresh left))
(define-fun commit () Int
  (ite (< right second) 3 (ite (= second 192) 0 (ite (< second left) 2 1))))
(define-fun old () Int (ite (< right left) 3 (ite (< left 192) 1 0)))

(echo "01 Preview returns the same choice as actual insertion and selection")
(push)
(assert (distinct preview commit))
(check-sat)
(pop)

(echo "02 A missing node row cannot be selected without a shared local route")
(push)
(assert (and (not enabled) (= preview 2)))
(check-sat)
(pop)

(echo "03 A platform row cannot win for a tenant without fallback permission")
(push)
(assert (and owned (not fallback) (= preview 2)))
(check-sat)
(pop)

(echo "04 An earlier equally ranked row wins the tie")
(push)
(assert (and (= left simulated) (< left 192) (<= left right) (distinct preview 1)))
(check-sat)
(pop)

(echo "05 Scanning the old list ignores the only candidate")
(push)
(assert (and (= old 0) (= commit 2)))
(check-sat)
(get-value (left right cap fresh remote enabled present old preview commit))
(pop)

(echo "06 Appending a virtual row at the end can lose a stable tie")
(push)
(assert (and (= right fresh) (= commit 2) (= old 3)))
(check-sat)
(get-value (left right fresh old commit))
(pop)

(echo "07 A concurrent input change is outside the stable-snapshot guarantee")
(push)
(assert (and (= preview 2) (distinct preview old)))
(check-sat)
(get-value (present fresh preview old))
(pop)
