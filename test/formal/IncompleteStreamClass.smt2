; Focus on 5xx statuses with no queue-full, overload or other special
; provider signatures. 0 denotes an unknown explicit classification;
; 1 transport, 2 timeout, 3 overload, 4 other server errors. 'exact' models
; exact string equality on the signature, not a match in the free-form body.
(set-logic QF_LIA)
(declare-const status Int)
(declare-const explicit Int)
(declare-const exact Bool)
(declare-const bodyMatch Bool)
(assert (and (<= 500 status) (<= status 599) (>= explicit 0)))
(define-fun special () Bool (and (= status 502) exact))
(define-fun inferred () Int (ite special 1 (ite (= status 504) 2 (ite (= status 529) 3 4))))
(define-fun actual () Int (ite (> explicit 0) explicit inferred))

(echo "01 An explicit classification always wins")
(push)
(assert (and (> explicit 0) (distinct actual explicit)))
(check-sat)
(pop)

(echo "02 An unclassified transport result requires the exact 502 combination")
(push)
(assert (and (= explicit 0) (= actual 1) (not special)))
(check-sat)
(pop)

(echo "03 Every unclassified synthetic incomplete stream maps to transport")
(push)
(assert (and (= explicit 0) special (distinct actual 1)))
(check-sat)
(pop)

(echo "04 The timeout and overload statuses do not change")
(push)
(assert (and (= explicit 0) (or (and (= status 504) (distinct actual 2)) (and (= status 529) (distinct actual 3)))))
(check-sat)
(pop)

(echo "05 A free-form body match alone cannot identify the synthetic signal")
(push)
(assert (and (= explicit 0) (= status 502) bodyMatch (not exact) (= actual 4)))
(check-sat)
(get-value (bodyMatch exact actual))
(pop)

(echo "06 Ignoring an explicit override would change a server error to transport")
(push)
(assert (and special (= explicit 4) (distinct actual inferred)))
(check-sat)
(get-value (status exact actual inferred))
(pop)
