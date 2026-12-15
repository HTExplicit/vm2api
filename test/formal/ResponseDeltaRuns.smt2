; Text deltas are strings with scalar routing fields. A run can be combined
; only when all three routing fields agree. A late terminal determines which
; route, if any, is suppressed. No assumption is made on the characters in
; each delta or on the order in which the consumer calls finish.
(set-logic QF_SLIA)
(declare-const before String)
(declare-const first String)
(declare-const second String)
(declare-const after String)
(declare-const changed String)
(declare-const same-output Bool)
(declare-const same-item Bool)
(declare-const same-content Bool)
(declare-const show-first Bool)
(declare-const show-second Bool)
(define-fun same-route () Bool (and same-output same-item same-content))
(assert (=> same-route (= show-first show-second)))
(define-fun visible ((keep Bool) (x String)) String (ite keep x ""))
(define-fun by-event () String
  (str.++ before (visible show-first first) (visible show-second second) after))
(define-fun by-run () String
  (str.++ before (visible show-first (str.++ first second)) after))

(echo "01 Combining adjacent equal routes preserves the projected transcript")
(push)
(assert (and same-route (distinct by-event by-run)))
(check-sat)
(pop)

(echo "02 A suppressed route contributes no bytes to the visible transcript")
(push)
(assert (and same-route (not show-first) (distinct by-run (str.++ before after))))
(check-sat)
(pop)

(echo "03 Two visible events retain their order even for a delta-only fallback")
(push)
(assert (and show-first show-second (distinct by-run by-event)))
(check-sat)
(pop)

(echo "04 The first string survives a later mutation of the transport object")
(push)
(assert (and (distinct first changed) (= (str.++ first second) (str.++ changed second))))
(check-sat)
(pop)

(echo "05 Retaining a reused event can replace the original first piece")
(push)
(assert (and (= first "A") (= second "B") (= changed second) (distinct (str.++ first second) (str.++ changed second))))
(check-sat)
(get-value (first second changed (str.++ first second) (str.++ changed second)))
(pop)

(echo "06 Ignoring the output index field may combine differently routed pieces")
(push)
(assert (and (not same-output) same-item same-content show-first (not show-second) (= first "a") (= second "b") (= before "") (= after "") (distinct by-run by-event)))
(check-sat)
(get-value (same-output same-item same-content by-event by-run))
(pop)

(echo "07 Ignoring the item ID field may combine differently routed pieces")
(push)
(assert (and (not same-item) same-output same-content show-first (not show-second) (= first "a") (= second "b") (= before "") (= after "") (distinct by-run by-event)))
(check-sat)
(get-value (same-output same-item same-content by-event by-run))
(pop)

(echo "08 Ignoring the content index field may combine differently routed pieces")
(push)
(assert (and (not same-content) same-output same-item show-first (not show-second) (= first "a") (= second "b") (= before "") (= after "") (distinct by-run by-event)))
(check-sat)
(get-value (same-output same-item same-content by-event by-run))
(pop)
