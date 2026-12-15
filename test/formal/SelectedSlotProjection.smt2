
; Represent an ordered list by its first matching position and the position
; of the canonical filename, if present. No assumption about scan order.
; Exit values are non-negative ids, where 0 means no exit. The summary and
; projection both obtain the proxy field from the same raw record. At a full
; refresh every noncanonical record adds its reported id to the aliases set.
(set-logic QF_AUFLIA)
(declare-const byPosition (Array Int Int))
(declare-const first Int)
(declare-const canonical Int)
(declare-const wanted Int)
(declare-const returned Int)
(declare-const managed Int)
(declare-const seenAlias Bool)
(declare-const validName Bool)
(declare-const changed Bool)
(declare-const current Int)
(assert (and (>= managed 0) (>= current 0) (>= first -1) (>= canonical -1)))
(define-fun matches () Bool (and validName (>= canonical 0) (= wanted returned)))
(assert (=> matches (and (>= first 0) (<= first canonical))))
; In a stable inventory, an earlier first match necessarily had another filename.
(assert (=> (and matches (not changed) (< first canonical)) seenAlias))
(assert (=> (and matches (not changed)) (= current (select byPosition canonical))))
(define-fun listed () Int (ite (< first 0) 0 (select byPosition first)))
(define-fun slow () Int (ite (> managed 0) managed listed))
(define-fun needFile () Bool (and (= managed 0) validName (not seenAlias)))
(define-fun direct () Bool (and needFile matches))
(define-fun fast () Int (ite direct current slow))

(echo "01 Stable full inventory and selected lookup agree")
(push)
(assert (and (not changed) (distinct fast slow)))
(check-sat)
(pop)

(echo "02 A managed exit bypasses filesystem reads")
(push)
(assert (and (> managed 0) (or needFile (distinct fast managed))))
(check-sat)
(pop)

(echo "03 A missing or mismatched record preserves the fallback")
(push)
(assert (and (or (< canonical 0) (distinct wanted returned)) (or direct (distinct fast slow))))
(check-sat)
(pop)

(echo "04 Reserved filenames are never opened by the direct path")
(push)
(assert (and (not validName) needFile))
(check-sat)
(pop)

(echo "05 A recorded alias always retains the inventory ordering")
(push)
(assert (and seenAlias (or direct (distinct fast slow))))
(check-sat)
(pop)

(echo "06 A known earlier alias breaks an unguarded direct lookup")
(push)
(assert (and (= managed 0) (not changed) matches (< first canonical) (> listed 0) (distinct listed current)))
(check-sat)
(get-value (first canonical current listed fast seenAlias))
(pop)

(echo "07 A new alias between refreshes can violate first-match equivalence")
(push)
(assert (and changed direct (< first canonical) (> listed 0) (distinct fast slow)))
(check-sat)
(get-value (first canonical current listed seenAlias changed fast slow))
(pop)

(echo "08 Comparing the wrong id could attribute a failure to an unrelated exit")
(push)
(assert (and needFile (>= canonical 0) (distinct returned wanted) (> current 0) (= first -1)))
(check-sat)
(get-value (wanted returned current listed fast))
(pop)
