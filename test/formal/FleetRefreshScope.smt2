
; Arbitrary slot in the returned VM list. The set of Darwin nodes comes
; from the observed node inventory. No assumption that offline nodes are
; correctly reported. All-selected is the API meaning of an empty id list.
(set-logic QF_LIA)
(declare-const claude Bool)
(declare-const nativeHost Bool)
(declare-const elsewhere Int)
(declare-const excluded Int)
(assert (and (>= elsewhere 0) (>= excluded 0)))
(define-fun eligible () Bool (and claude (not nativeHost)))
(define-fun selected () Int (+ elsewhere (ite eligible 1 0)))
(define-fun total () Int (+ elsewhere excluded 1))
(define-fun submit () Bool (> selected 0))
(define-fun addressed () Bool (and submit (or (= selected 0) eligible)))
(define-fun skipped () Int (- total selected))
; Kernel synchronization uses the slot family and presence of a remote node.
; The removed enrichment added a node platform only, never changing either.
(declare-const allOthersLocalCodex Bool)
(declare-const local Bool)
(declare-const codex Bool)
(declare-const originalPlatform Int)
(declare-const inferredPlatform Int)
(define-fun sync ((here Bool) (gpt Bool) (unusedPlatform Int)) Bool
  (not (and allOthersLocalCodex here gpt)))

(echo "01 No native or non-Claude slot can be addressed")
(push)
(assert (and addressed (or nativeHost (not claude))))
(check-sat)
(pop)

(echo "02 Every eligible occurrence is addressed")
(push)
(assert (and eligible (not addressed)))
(check-sat)
(pop)

(echo "03 An empty selection suppresses the API call")
(push)
(assert (and (= selected 0) submit))
(check-sat)
(pop)

(echo "04 Skipped plus selected count equals the original multiplicity")
(push)
(assert (or (< skipped 0) (distinct skipped (+ excluded (ite eligible 0 1)))))
(check-sat)
(pop)

(echo "05 Node platform enrichment is irrelevant to the kernel decision")
(push)
(assert (distinct (sync local codex originalPlatform) (sync local codex inferredPlatform)))
(check-sat)
(pop)

(echo "06 Unconditionally submitting an empty id list could address every slot")
(push)
(assert (and (= selected 0) (> total 0) (not addressed)))
(check-sat)
(get-value (claude nativeHost total selected submit))
(pop)

(echo "07 Family-only filtering admits native macOS hosts")
(push)
(assert (and claude nativeHost (not addressed)))
(check-sat)
(get-value (claude nativeHost addressed))
(pop)
