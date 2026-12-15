
; gemini-maintenance.ts. Model object lookup as own lookup followed by the
; prototype chain. The static label table has nonempty string values and no
; empty key. Result classes: 0=null, 1=own label, 2=inherited non-string.
(set-logic QF_LIA)
(declare-const nonempty Bool)
(declare-const own Bool)
(declare-const inherited Bool)
(assert (=> own nonempty))
(define-fun legacy () Int (ite nonempty (ite own 1 (ite inherited 2 0)) 0))
(define-fun guarded () Int (ite (and nonempty own) 1 0))

(echo "01 Only own keys produce labels")
(push)
(assert (distinct own (= guarded 1)))
(check-sat)
(pop)

(echo "02 No inherited value can escape")
(push)
(assert (= guarded 2))
(check-sat)
(pop)

(echo "03 Existing keys including shadows keep their original result")
(push)
(assert (and own (distinct legacy guarded)))
(check-sat)
(pop)

(echo "04 Unknown keys without a prototype binding remain null")
(push)
(assert (and (not own) (not inherited) (not (= legacy guarded 0))))
(check-sat)
(pop)

(echo "05 An inherited method is a counterexample to the old string or null contract")
(push)
(assert (and (= legacy 2) (= guarded 0)))
(check-sat)
(get-value (nonempty own inherited legacy guarded))
(pop)

(echo "06 A declared key can intentionally shadow a prototype binding")
(push)
(assert (and inherited own (= guarded 1)))
(check-sat)
(get-value (nonempty own inherited guarded))
(pop)
