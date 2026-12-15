; A selected canonical file and a possible earlier record in the same directory.
; The earlier file did not match when the prefix was certified. Zero is missing
; or unreadable. The fresh guard sees the true ID, and a forced rescan sees
; current bytes. Excludes writes during a lookup and changes to other gates.
(set-logic QF_LIA)
(declare-const filename Int)
(declare-const target Int)
(declare-const before Int)
(declare-const after Int)
(declare-const canonicalExit Int)
(declare-const earlierExit Int)
(declare-const notified Bool)
(declare-const directoryChanged Bool)
(assert (and (> filename 0) (> target 0) (distinct filename target)))
(assert (and (>= before 0) (>= after 0) (distinct before target)))
(assert (and (> canonicalExit 0) (> earlierExit 0) (distinct canonicalExit earlierExit)))
(define-fun known () Bool (distinct before filename))
(define-fun changed () Bool (distinct before after))
(define-fun visible () Bool (or notified directoryChanged))
(define-fun expected () Int (ite (= after target) earlierExit canonicalExit))
(define-fun previous () Int (ite visible expected canonicalExit))
(define-fun guarded () Int (ite (or visible (and known changed)) expected canonicalExit))

; 1. An existing alias can gain priority before notification.
(push)
(assert (and known (> before 0) (not visible) (= after target)))
(assert (distinct previous expected))
(check-sat)
(get-value (filename target before after previous expected guarded))
(pop)
; 2. A known mismatch is rechecked even with no change to the directory.
(push)
(assert known)
(assert (distinct guarded expected))
(check-sat)
(pop)
; 3. Repairing a previously skipped record is covered, too.
(push)
(assert (= before 0))
(assert (= after target))
(assert (distinct guarded earlierExit))
(check-sat)
(pop)
; 4. Correctly named inputs that stay correctly named need no extra check.
(push)
(assert (= filename before))
(assert (= after before))
(assert (distinct guarded expected))
(check-sat)
(pop)
; 5. Counterexample when a previously canonical sibling silently changes ID.
(push)
(assert (= before filename))
(assert (= after target))
(assert (not visible))
(assert (distinct guarded expected))
(check-sat)
(get-value (filename before target after notified directoryChanged guarded expected))
(pop)
; 6. A delivered event or a changed directory invalidates the remembered order.
(push)
(assert visible)
(assert (distinct guarded expected))
(check-sat)
(pop)
; 7. A deterministic observer with identical pre-event observations cannot
; choose correctly both when a sibling stays canonical and when it changes.
(declare-const answer Int)
(push)
(assert (= before filename))
(assert (= after target))
(assert (not visible))
(assert (= answer canonicalExit))
(assert (= answer expected))
(check-sat)
(pop)
; Directory-stable work: a core scan and one visit per known irregular file.
; budget is the sum of guard visits before previous lookups. A retained
; irregular record may be beyond the current prefix after a partial rescan.
; n bounds the stable directory after stale paths have been reconsidered.
(declare-const n Int)
(declare-const cursor Int)
(declare-const end Int)
(declare-const requests Int)
(declare-const extra Int)
(declare-const budget Int)
(declare-const work Int)
(assert (and (>= n 0) (>= cursor 0) (<= cursor end) (<= end n)))
(assert (and (>= requests 0) (>= extra 0) (<= extra n) (>= budget 0)))
(assert (and (>= work 0) (<= work (+ cursor requests budget))))
(define-fun core () Int (ite (= cursor end) 1 (- end cursor)))
(define-fun cost () Int (+ work core extra))
; 8. The next prefix still has the same scan bound plus its explicit guard cost.
(push)
(assert (> cost (+ end requests 1 budget extra)))
(check-sat)
(pop)
; 9. There is no new file access in the clean case.
(push)
(assert (= extra 0))
(assert (distinct cost (+ work core)))
(check-sat)
(pop)
; 10. A full two-file prefix with one alias, and three repeated lookups,
; can make six total visits instead of the clean-directory bound of five.
(push)
(assert (and (= n 2) (= cursor 2) (= end 2) (= requests 2)))
(assert (and (= extra 1) (= budget 1) (= work 4)))
(assert (> cost (+ n requests 1)))
(check-sat)
(get-value (n requests cursor end extra budget work cost))
(pop)

; Two known files, with the first claiming the target at step 1. This may
; terminate the prefix before the second file. While the first remains the
; winner, the second may also claim the target. At step 3 the first retracts.
; No asynchronous notification and no visible stamp change during the trace.
(declare-const rankA Int)
(declare-const rankB Int)
(declare-const initiallyKnown Bool)
(declare-const stillIrregular Bool)
(declare-const claimsTarget Bool)
(assert (and (<= 0 rankA) (< rankA rankB) (< rankB n)))
(define-fun shortPrefix () Int (+ rankA 1))
(define-fun retained () Bool (and initiallyKnown stillIrregular))
(define-fun discarded () Bool (and retained (< rankB shortPrefix)))
(define-fun newOwner () Int (ite claimsTarget rankB n))
(define-fun staleOwner () Int (ite discarded newOwner n))
(define-fun observedOwner () Int (ite retained newOwner n))
; 11. Clearing the entire set on a partial rebuild drops a real change.
(push)
(assert (and (= n 2) initiallyKnown stillIrregular claimsTarget))
(assert (distinct staleOwner newOwner))
(check-sat)
(get-value (n rankA rankB shortPrefix discarded staleOwner observedOwner newOwner))
(pop)
; 12. A retained mismatch remains visible beyond the new scan prefix.
(push)
(assert (and initiallyKnown stillIrregular))
(assert (distinct observedOwner newOwner))
(check-sat)
(pop)
; 13. A removed or repaired file does not remain in the previous set.
(push)
(assert (not stillIrregular))
(assert retained)
(check-sat)
(pop)
