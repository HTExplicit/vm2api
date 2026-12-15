; One migration key under the runner's advisory lock. Assume SQL succeeds and
; a canonical checksum is stored. Crashes during non-transactional DDL are outside this model.
(set-logic ALL)
(declare-datatypes () ((Record pending (applied (digest Int)))))
(declare-const ledger (Array String Record))
(declare-const key String)
(declare-const other String)
(declare-const sha Int)
(define-fun mismatch ((r Record) (h Int)) Bool (and ((_ is applied) r) (distinct (digest r) h)))
(define-fun step ((rows (Array String Record)) (k String) (h Int)) (Array String Record)
  (ite (= (select rows k) pending) (store rows k (applied h)) rows))
(define-fun next () (Array String Record) (step ledger key sha))
; Every local key contains p. Numeric releases cannot collide with it.
(define-fun numeric ((s String)) Bool (str.in_re s (re.+ (re.range "0" "9"))))
(push)(assert (numeric key))(assert (= key (str.++ "041p0" other)))(check-sat)(pop)
; Unrelated keys, including previously deployed versions, are left alone.
(push)(assert (distinct key other))
(assert (distinct (select next other) (select ledger other)))(check-sat)(pop)
; Applying an already accepted file is a fixed point.
(push)(assert (distinct (step next key sha) next))(check-sat)(pop)
; Two distinct filenames commute when their version keys are distinct.
(declare-const sha2 Int)
(push)(assert (distinct key other))
(assert (distinct (step next other sha2) (step (step ledger other sha2) key sha)))(check-sat)(pop)
; Recording an absent key always installs the given digest.
(push)(assert (= (select ledger key) pending))
(assert (distinct (select next key) (applied sha)))(check-sat)(pop)
; Reusing a deployed number for a different file can stop startup.
(push)(assert (= key "037"))(assert (= (select ledger key) (applied 1)))
(assert (= sha 2))(assert (mismatch (select ledger key) sha))
(check-sat)(get-value (key (select ledger key) sha))(pop)
; A mismatch can never replace an existing digest with its own.
(push)(assert (mismatch (select ledger key) sha))
(assert (= (select next key) (applied sha)))(check-sat)(pop)
