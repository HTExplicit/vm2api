; Visible is the identity of the complete file at the chosen path. Rename is
; an atomic filesystem operation. This describes operation failures, not power loss.
(set-logic ALL)
(declare-datatypes () ((Phase Writing Sealed Committed Published Failed)))
(declare-datatypes () ((Event FinishGzip CommitSnapshot Rename Fail)))
(declare-datatypes () ((State (S (phase Phase) (visible Int)))))
(declare-const previous Int)(declare-const candidate Int)
(declare-const s State)(declare-const e Event)
(define-fun valid ((v State)) Bool (= (visible v) (ite (= (phase v) Published) candidate previous)))
(define-fun step ((v State) (event Event)) State
  (ite (and (= event FinishGzip) (= (phase v) Writing)) (S Sealed (visible v))
  (ite (and (= event CommitSnapshot) (= (phase v) Sealed)) (S Committed (visible v))
  (ite (and (= event Rename) (= (phase v) Committed)) (S Published candidate)
  (ite (and (= event Fail) (distinct (phase v) Published)) (S Failed (visible v)) v)))))
; Initiation and preservation prove the publication invariant for finite traces.
(push)(assert (not (valid (S Writing previous))))(check-sat)(pop)
(push)(assert (valid s))(assert (not (valid (step s e))))(check-sat)(pop)
; A reported failure before publication preserves the old bytes.
(push)(assert (valid s))(assert (distinct (phase s) Published))
(assert (distinct (visible (step s Fail)) previous))(check-sat)(pop)
; Opening the final file for writing before COMMIT destroys this property.
(push)(assert (distinct candidate previous))(assert (not (valid (S Writing candidate))))
(check-sat)(get-value (candidate previous))(pop)
; Exclusive publication chooses an unoccupied name. -1 denotes no file.
(declare-const files (Array Int Int))(declare-const name Int)(declare-const existing Int)
(push)(assert (= (select files name) (- 1)))(assert (distinct (select files existing) (- 1)))
(assert (distinct (select files existing) (select (store files name candidate) existing)))(check-sat)(pop)
; Timestamp collisions overwrite an existing recovery point without exclusivity.
(push)(assert (= name existing))(assert (distinct (select files name) (- 1)))
(assert (distinct (select files existing) (select (store files name candidate) existing)))
(check-sat)(get-value (name candidate (select files existing)))(pop)
