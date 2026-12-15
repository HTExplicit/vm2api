; The default positive, unit-increment BIGSERIAL can issue the next ID if the
; archived maximum is below PostgreSQL's int8 ceiling. Rows may have negative IDs.
(set-logic ALL)
(declare-const peak Int)
(declare-const rowId Int)
(assert (< peak 9223372036854775807))
(define-fun nextId ((hasRows Bool) (maximum Int)) Int
  (ite hasRows (+ 1 (ite (> maximum 1) maximum 1)) 1))
(push)(assert (<= rowId peak))(assert (<= (nextId true peak) rowId))(check-sat)(pop)
(push)(assert (distinct (nextId false peak) 1))(check-sat)(pop)
(push)(assert (>= peak 1))(assert (distinct (nextId true peak) (+ peak 1)))(check-sat)(pop)
; The old path converted MAX(bigint) to binary64 before calling setval.
; At this maximum its very next ID collides with an archived row.
(define-fun rounded () Int (to_int (fp.to_real ((_ to_fp 11 53) RNE (to_real peak)))))
(push)(assert (= peak 9007199254740993))(assert (= (nextId true rounded) peak))
(check-sat)(get-value (peak rounded))(pop)
