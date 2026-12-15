; A verified filename is an identity. "remaining" maps exact names to membership,
; as in Set.delete in verifyCragArchive. File contents need not be unique.
(set-logic QF_AUFLIA)
(declare-const remaining (Array Int Bool))
(declare-const member Int)
(declare-const other Int)
(define-fun consumed () (Array Int Bool) (store remaining member false))

; A consumed filename cannot be accepted by another row of the pin list.
(push)
(assert (select remaining member))
(assert (select consumed member))
(check-sat)
(pop)

; Consuming one filename leaves every distinct filename's eligibility unchanged.
(push)
(assert (distinct member other))
(assert (distinct (select remaining other) (select consumed other)))
(check-sat)
(pop)

; An unknown name cannot become eligible as the scan consumes other names.
(push)
(assert (not (select remaining other)))
(assert (select consumed other))
(check-sat)
(pop)

; Equal bytes do not imply equal filenames. A check of row count and bytes alone
; can accept the same filename twice while a different member remains unexamined.
(declare-const content (Array Int Int))
(push)
(assert (distinct member other))
(assert (and (select remaining member) (select remaining other)))
(assert (= (select content member) (select content other)))
(assert (select consumed other))
(check-sat)
(pop)
