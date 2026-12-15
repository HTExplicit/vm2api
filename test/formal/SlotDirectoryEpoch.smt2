; Ordered lookup of one selected id. The published application
; writes records by rename. When the observed directory stamp changes,
; a lookup forgets its previous order and scans to the first match.
; A managed exit overrides this lookup. This is a snapshot abstraction:
; no concurrent write during a single lookup, and no claim that stamps
; distinguish all writes. An in-place change to an unrelated slot's id
; or a directory timestamp collision can hide an earlier new alias.
(set-logic QF_LIA)
(declare-const managed Int)
(declare-const canonical Int)
(declare-const earlier Int)
(declare-const hasEarlier Bool)
(declare-const matches Bool)
(declare-const valid Bool)
(declare-const remembered Bool)
(declare-const changed Bool)
(declare-const stampChanged Bool)
(declare-const stampReadable Bool)
(assert (and (>= managed 0) (>= canonical 0) (>= earlier 0)))
; A confirmed canonical first match remains first if the inventory has not changed.
(assert (=> (and remembered (not changed)) (not hasEarlier)))
(define-fun priorDirect () Bool (and valid matches remembered))
(define-fun rescan () Bool (and stampReadable (or stampChanged (not remembered))))
(define-fun direct () Bool (and stampReadable valid matches (ite rescan (not hasEarlier) remembered)))
(define-fun ordered () Int (ite hasEarlier earlier (ite matches canonical 0)))
(define-fun expected () Int (ite (> managed 0) managed ordered))
(define-fun previous () Int (ite (and (= managed 0) priorDirect) canonical expected))
(define-fun result () Int (ite (and (= managed 0) direct) canonical expected))

(echo "01 A stable inventory preserves the ordered exit")
(push)
(assert (and (not changed) (distinct result expected)))
(check-sat)
(pop)

(echo "02 A distinguishable directory change restores ordered selection")
(push)
(assert (and stampChanged (distinct result expected)))
(check-sat)
(pop)

(echo "03 An earlier alias after a rescan disallows a direct result")
(push)
(assert (and rescan hasEarlier direct))
(check-sat)
(pop)

(echo "04 An unreadable directory, mismatched id or reserved id takes the fallback")
(push)
(assert (and direct (or (not stampReadable) (not matches) (not valid))))
(check-sat)
(pop)

(echo "05 No direct lookup can displace an explicit managed result")
(push)
(assert (and (> managed 0) (distinct result managed)))
(check-sat)
(pop)

(echo "06 When every order change is observable the lookup agrees for any selected id")
(push)
(assert (and (=> changed stampChanged) (distinct result expected)))
(check-sat)
(pop)

(echo "07 An inserted alias used to be hidden until the next complete refresh")
(push)
(assert (and changed hasEarlier stampChanged stampReadable (> earlier 0) (distinct previous expected) (= result expected)))
(check-sat)
(get-value (earlier canonical remembered previous result expected))
(pop)

(echo "08 A hidden in-place id change still refutes unconditional equivalence")
(push)
(assert (and changed (not stampChanged) (distinct result expected)))
(check-sat)
(get-value (remembered hasEarlier changed stampChanged result expected))
(pop)
