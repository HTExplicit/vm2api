; One writer serializes database requests. Independent external SQL writers
; and process termination before flush are outside this model.
(set-logic ALL)
(declare-datatypes () ((Selection cleared (selected (id Int))) (Pending idle (want (target Selection)))))
(declare-const persisted Selection)(declare-const sent Selection)(declare-const newest Selection)
(declare-const success Bool)(declare-const applied Bool)(declare-const pending Pending)
; Acknowledgement implies application. A lost reply does not tell us whether the DB committed.
(assert (=> success applied))
(define-fun actual () Selection (ite applied sent persisted))
(define-fun afterAck () Pending (ite (and success (= newest sent)) idle (want newest)))
(define-fun drain ((p Pending) (current Selection)) Selection (ite (= p idle) current (target p)))
(push)(assert (distinct (drain afterAck actual) newest))(check-sat)(pop)
(push)(assert (= afterAck idle))(assert (distinct actual newest))(check-sat)(pop)
; Old deduplication against the last confirmed value ignores B then A while B is pending.
(define-fun oldQueue () Pending (ite (= newest persisted) (want sent) (want newest)))
(push)(assert (= persisted (selected 1)))(assert (= sent (selected 2)))(assert (= newest persisted))
(assert (distinct (drain oldQueue persisted) newest))(check-sat)(get-value (persisted sent newest oldQueue))(pop)
; With an uncertain outcome, retaining the old cache can suppress a necessary write.
(push)(assert (not success))(assert applied)(assert (= newest persisted))(assert (distinct newest actual))
(check-sat)(get-value (persisted sent newest actual afterAck))(pop)
; Clear and select share an ordered queue. The last identical desired value may
; be coalesced even if other intermediate requests arrived.
(define-fun queue ((p Pending) (latest Selection) (confirmed Selection)) Pending
  (ite (and (= p idle) (distinct latest cleared) (= latest confirmed)) idle (want latest)))
(push)(assert (distinct (drain (queue pending newest persisted) persisted) newest))(check-sat)(pop)
(push)(assert (distinct (queue (queue pending newest persisted) newest persisted) (queue pending newest persisted)))
(check-sat)(pop)
; The earlier separate DELETE chain could run after a later selected value.
(push)(assert (= sent cleared))(assert ((_ is selected) newest))(assert (distinct sent newest))
(check-sat)(get-value (sent newest))(pop)
; Missing-file recovery is exclusive. For each row, the SQL anti-join compares
; non-null IDs. A conflicting file wins even when it appeared after enumeration.
(declare-const inInventory Bool)(declare-const validMirror Bool)(declare-const existsNow Bool)
(declare-const local Int)(declare-const mirror Int)
(define-fun create () Bool (and (not inInventory) validMirror (not existsNow)))
(define-fun fileAfter () Int (ite create mirror local))
(push)(assert existsNow)(assert (distinct local fileAfter))(check-sat)(pop)
(push)(assert (not inInventory))(assert validMirror)(assert (not existsNow))
(assert (or (not create) (distinct fileAfter mirror)))(check-sat)(pop)
(push)(assert inInventory)(assert create)(check-sat)(pop)
(push)(assert (not inInventory))(assert validMirror)(assert existsNow)(assert (distinct mirror local))
(check-sat)(get-value (inInventory existsNow local mirror create)) (pop)
