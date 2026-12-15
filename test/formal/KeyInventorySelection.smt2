; For one requested ID, specification state summarizes the scanned prefix.
; A qualifying row is a current candidate or a retained account in edit mode.
(set-logic ALL)
(declare-datatypes () ((Match Missing Ineligible Eligible)))
(declare-const state Match)
(declare-const seen Bool)
(declare-const qualified Bool)
(declare-const rowMatches Bool)
(declare-const candidate Bool)
(declare-const edit Bool)
(declare-const retained Bool)
(declare-const nextCandidate Bool)
(define-fun accepts ((ok Bool)) Bool (or ok (and edit retained)))
(define-fun step ((s Match) (hit Bool) (ok Bool)) Match
  (ite (or (not hit) (= s Eligible)) s (ite ok Eligible Ineligible)))
(define-fun equivalent ((s Match) (found Bool) (good Bool)) Bool
  (and (= found (not (= s Missing))) (= good (= s Eligible))))
(push)
  (assert (not (equivalent Missing false false)))
  (check-sat) ; empty inventory prefix
(pop)
(push)
  (assert (equivalent state seen qualified))
  (assert (not (equivalent (step state rowMatches (accepts candidate))
    (or seen rowMatches) (or qualified (and rowMatches (accepts candidate))))))
  (check-sat) ; induction for both existence and qualification
(pop)
(push)
  (assert (distinct (step Eligible rowMatches nextCandidate) Eligible))
  (check-sat) ; every eligible entry is final, hence a fully eligible request may stop
(pop)
(push)
  (assert (distinct (step (step state true (accepts candidate)) true (accepts nextCandidate))
                    (step (step state true (accepts nextCandidate)) true (accepts candidate))))
  (check-sat) ; reordering duplicate inventory rows preserves the answer
(pop)
(push)
  (assert edit) (assert retained)
  (assert (distinct (step Missing true (accepts false)) Eligible))
  (check-sat) ; retained, still-present dormant accounts remain selectable
(pop)
(push)
  (assert (not retained)) (assert (not candidate)) (assert nextCandidate)
  (assert (distinct (step Missing true (accepts candidate))
                    (step (step Missing true (accepts candidate)) true (accepts nextCandidate))))
  (check-sat) ; stopping at the first matching ID loses a later eligible duplicate
(pop)
(push)
  (assert edit) (assert retained) (assert (not rowMatches))
  (assert (= (step Missing rowMatches (accepts candidate)) Missing))
  (check-sat) ; retention by itself cannot establish that the account still exists
(pop)
(push)
  (assert (not edit)) (assert retained) (assert (not candidate))
  (assert (= (step Missing true (accepts candidate)) Ineligible))
  (check-sat) ; applying edit retention to creation would admit a dormant selection
(pop)
