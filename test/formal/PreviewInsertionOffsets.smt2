
; The matcher supplies an original UTF-16 boundary in [0,length]; no claim
; about arbitrary HTML tokenization. A fragment has cut=length. An insertion
; moves every original unit at or beyond the cut right by the script width.
; U+0130 lowercases to U+0069 U+0307 in JavaScript, adding one unit per copy.
(set-logic QF_LIA)
(declare-const len Int)
(declare-const cut Int)
(declare-const script Int)
(declare-const expansions Int)
(declare-const i Int)
(declare-const j Int)
(assert (and (>= len 0) (>= cut 0) (<= cut len) (> script 0)
             (>= expansions 0) (<= expansions cut)))
(define-fun original ((x Int)) Bool (and (<= 0 x) (< x len)))
(define-fun place ((x Int)) Int (ite (< x cut) x (+ x script)))
(define-fun inserted ((x Int)) Bool (and (<= cut x) (< x (+ cut script))))
(define-fun undo ((x Int)) Int (ite (< x cut) x (- x script)))
(define-fun old () Int (+ cut expansions))

(echo "01 No original code unit lies in the inserted script")
(push)
(assert (and (original i) (inserted (place i))))
(check-sat)
(pop)

(echo "02 Insertion preserves order and distinct positions")
(push)
(assert (and (original i) (original j) (< i j) (>= (place i) (place j))))
(check-sat)
(pop)

(echo "03 Removing the inserted range recovers every source index")
(push)
(assert (and (original i) (distinct (undo (place i)) i)))
(check-sat)
(pop)

(echo "04 Every non-script output unit is covered by the input mapping")
(push)
(assert (and (<= 0 j) (< j (+ len script)) (not (inserted j)) (not (and (original (undo j)) (= (place (undo j)) j)))))
(check-sat)
(pop)

(echo "05 Fragment insertion leaves every source unit in place")
(push)
(assert (and (= cut len) (original i) (distinct (place i) i)))
(check-sat)
(pop)

(echo "06 One expanding character shifts a lowercased closing-tag index inside the tag")
(push)
(assert (and (= len 15) (= cut 8) (= expansions 1) (< cut old) (< old (+ cut 7))))
(check-sat)
(get-value (len cut expansions old))
(pop)

(echo "07 Many expansions can move the old index beyond the original document")
(push)
(assert (and (= len 23) (= cut 16) (= expansions 9) (> old len)))
(check-sat)
(get-value (len cut expansions old))
(pop)
