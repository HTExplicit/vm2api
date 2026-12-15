; f7a5f8ca2. Local eligibility passed to the scheduler. Managed pool
; membership itself is checked by the scheduler, outside this projection.
(set-logic QF_UF)
(declare-const managed Bool)
(declare-const ownerMatches Bool)
(declare-const ready Bool)
(declare-const legacyAllows Bool)
(declare-const member Bool)
(define-fun eligible () Bool (and ready ownerMatches (or managed legacyAllows)))
(define-fun accepted () Bool (and eligible (or (not managed) member)))
(push)(assert accepted)(assert (not ownerMatches))(check-sat)(pop)
(push)(assert accepted)(assert (not ready))(check-sat)(pop)
(push)(assert accepted)(assert managed)(assert (not member))(check-sat)(pop)
(push)(assert accepted)(assert (not managed))(assert (not legacyAllows))(check-sat)(pop)
; Previously a stale copied list excluded an otherwise eligible managed member.
(push)(assert managed)(assert accepted)(assert (not legacyAllows))
(check-sat)(get-value (ownerMatches ready legacyAllows member)) (pop)
