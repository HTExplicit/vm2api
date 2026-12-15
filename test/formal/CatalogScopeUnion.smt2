
; Pairwise semantics of slot-model-gate.mjs. Model names are nonempty strings;
; equality implies equal canonical names. Prefix means exactly a dash boundary
; in either direction. A null family check, as in the implementation, is not
; an explicit mismatch. Resolution and canonicalization are deterministic for
; one listing. This model does not verify the alias parser or data sources.
(set-logic QF_UF)
(declare-const exact Bool)
(declare-const canonical Bool)
(declare-const leftPrefix Bool)
(declare-const rightPrefix Bool)
(declare-const differentVersion Bool)
(declare-const oldSeen Bool)
(declare-const inItem Bool)
(declare-const earlierItem Bool)
(declare-const matchElsewhere Bool)
(declare-const leftListEmpty Bool)
(declare-const rightListEmpty Bool)
(assert (=> exact canonical))
(define-fun pair () Bool (or exact canonical
  (and (not differentVersion) (or leftPrefix rightPrefix))))
(define-fun compact () Bool (or canonical
  (and (or leftPrefix rightPrefix) (not differentVersion))))
(define-fun nested () Bool (or earlierItem (or inItem pair)))
(define-fun flat () Bool (or (or earlierItem inItem) compact))

(echo "01 Reordering the family test preserves the pair decision")
(push)
(assert (distinct pair compact))
(check-sat)
(pop)

(echo "02 A configured empty list inherits access even if pairwise membership is false")
(push)
(assert (and leftListEmpty (not (or leftListEmpty flat))))
(check-sat)
(pop)

(echo "03 Appending a normalized key to a flattened list agrees with nested existential checks")
(push)
(assert (distinct nested flat))
(check-sat)
(pop)

(echo "04 A new duplicate matching key cannot change a prior successful decision")
(push)
(assert (and oldSeen (distinct (or oldSeen compact) oldSeen)))
(check-sat)
(pop)

(echo "05 A prefix with an explicit version mismatch is insufficient")
(push)
(assert (and differentVersion (not canonical) compact))
(check-sat)
(pop)

(echo "06 Replacing the version check with plain prefix matching can widen membership")
(push)
(assert (and differentVersion (not canonical) leftPrefix (not compact)))
(check-sat)
(get-value (differentVersion canonical leftPrefix compact))
(pop)

(echo "07 Comparing raw identifiers alone misses canonical aliases")
(push)
(assert (and (not exact) canonical compact))
(check-sat)
(get-value (exact canonical compact))
(pop)

(echo "08 Sharing allowlist results between slots can expose a disallowed model")
(push)
(assert (and (not leftListEmpty) (not rightListEmpty) (not flat) matchElsewhere))
(check-sat)
(get-value (leftListEmpty rightListEmpty flat matchElsewhere))
(pop)
