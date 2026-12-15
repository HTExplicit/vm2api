; One database-owned transaction. Disk rollback succeeds and neither file is
; edited by an external writer. Process crashes are outside this model.
(set-logic ALL)
(declare-datatypes () ((Phase Original Staged Committed Reverted CacheFailed)))
(declare-datatypes () ((Event Move DbCommit DbFail CacheFail)))
(declare-datatypes () ((State (S (phase Phase) (newDisk Bool) (newDb Bool)))))
(define-fun valid ((s State)) Bool
  (and (= (newDisk s) (or (= (phase s) Staged) (= (phase s) Committed) (= (phase s) CacheFailed)))
       (= (newDb s) (or (= (phase s) Committed) (= (phase s) CacheFailed)))))
(define-fun step ((s State) (e Event)) State
  (ite (and (= (phase s) Original) (= e Move)) (S Staged true (newDb s))
  (ite (and (= (phase s) Staged) (= e DbCommit)) (S Committed (newDisk s) true)
  (ite (and (= (phase s) Staged) (= e DbFail)) (S Reverted false (newDb s))
  (ite (and (= (phase s) Committed) (= e CacheFail)) (S CacheFailed (newDisk s) (newDb s)) s)))))
(declare-const s State)(declare-const e Event)
(push)(assert (not (valid (S Original false false))))(check-sat)(pop)
(push)(assert (valid s))(assert (not (valid (step s e))))(check-sat)(pop)
(push)(assert (valid s))(assert (distinct (phase s) Staged))
(assert (distinct (newDisk s) (newDb s)))(check-sat)(pop)
; Undoing the files when a post-commit cache callback throws splits the two identifiers.
(push)(assert (valid s))(assert (= (phase s) Committed))
(assert (distinct false (newDb s)))(check-sat)(get-value ((phase s) (newDb s)))(pop)
; Authoritative file, home, and profile occupancy protect a stopped local slot.
; A stale mirror or pool membership alone is not evidence that the ID is occupied.
(declare-const file Bool)(declare-const home Bool)(declare-const profile Bool)
(declare-const mirror Bool)(declare-const membership Bool)
(define-fun occupied () Bool (or file home profile))
(push)(assert (not occupied))(assert (or file home profile))(check-sat)(pop)
(push)(assert (not occupied))(assert (or mirror membership))(check-sat)(get-value (mirror membership))(pop)
; Membership changes apply before and after the same atomic commit. Source
; and stale-target membership may both be present in several node families.
(declare-const version Int)
(declare-const sourceCount Int)(declare-const targetCount Int)
(assert (and (>= sourceCount 0) (>= targetCount 0)))
(define-fun bump () Int (+ version (ite (> (+ sourceCount targetCount) 0) 1 0)))
(push)(assert (or (< bump version) (> bump (+ version 1))
  (distinct (= version bump) (and (= sourceCount 0) (= targetCount 0)))))(check-sat)(pop)
; Identifying the pool only after removing stale destinations loses a notification.
(push)(assert (= sourceCount 0))(assert (= targetCount 1))
(assert (distinct (+ version (ite (> sourceCount 0) 1 0)) bump))
(check-sat)(get-value (sourceCount targetCount version bump))(pop)
