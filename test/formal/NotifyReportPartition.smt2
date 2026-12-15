; Day and hour reports use floor division, including for negative Unix times.
; Assumptions: valid calendar days are checked before accepting a timestamp,
; UTC offsets have magnitude below one day, and textual comparison of normal
; UTC stamps agrees with integer millisecond order.
(set-logic QF_LIA)
(declare-const now Int)
(declare-const t Int)
(declare-const peer Int)
(declare-const hourly Bool)
(declare-const weekly Bool)
(define-fun slots () Int (ite hourly 24 (ite weekly 7 30)))
(define-fun slot ((x Int)) Int (ite hourly (div x 3600000) (div x 86400000)))
(define-fun first () Int (+ (- (slot now) slots) 1))
(define-fun lower () Int (ite hourly (* first 3600000) (* first 86400000)))
(define-fun inside ((x Int)) Bool (and (>= x lower) (<= x now)))
(define-fun bucket ((x Int)) Int (- (slot x) first))
(push)(assert (inside t))(assert (or (< (bucket t) 0) (>= (bucket t) slots)))(check-sat)(pop)
(push)(assert (and (>= (bucket t) 0) (< (bucket t) slots) (<= t now)))
(assert (not (inside t)))(check-sat)(pop)
(push)(assert (not (inside lower)))(check-sat)(pop)
(push)(assert (distinct (bucket now) (- slots 1)))(check-sat)(pop)
; Grouping keeps the bucket of the earliest included event. Range filtering
; happens before MIN, so future members of a partial hour do not contribute.
(push)(assert (inside t))(assert (inside peer))(assert (= (slot t) (slot peer)))
(assert (distinct (bucket (ite (< t peer) t peer)) (bucket t)))(check-sat)(pop)
(push)(assert (= (slot now) (slot t)))(assert (> t now))(assert (not (inside t)))
(check-sat)(get-value (now t (bucket t)))(pop)
; A rolling 24-hour total can include a receipt missing from the aligned chart.
(push)(assert hourly)(assert (>= t (- now 86400000)))(assert (< t lower))
(check-sat)(get-value (t lower now))(pop)

; Bounds expanded by one written calendar day on either side cover offsets
; and 24:00. The written date must still exist.
(declare-const day Int)
(declare-const clock Int)
(declare-const offset Int)
(assert (and (>= clock 0) (<= clock 86400000) (> offset (- 86400000)) (< offset 86400000)))
(assert (= t (- (+ (* day 86400000) clock) offset)))
(define-fun scanned () Bool (and (>= day (- (div lower 86400000) 1)) (< day (+ (div now 86400000) 2))))
(push)(assert (inside t))(assert (not scanned))(check-sat)(pop)
(push)(assert (inside t))(assert (< day (div lower 86400000)))
(check-sat)(get-value (t day offset clock lower))(pop)

; The detail row is counted via exactly one of two disjoint branches.
; A summary first counts its written date, then applies the signed difference.
(declare-const special Bool)
(declare-const valid Bool)
(declare-const lexical Bool)
(assert (=> (not special) (= lexical (inside t))))
(define-fun accepted () Bool (and valid (inside t)))
(define-fun bit ((b Bool)) Int (ite b 1 0))
(define-fun raw () Int (bit (and valid lexical)))
(define-fun actual () Int (bit accepted))
(define-fun ordinary () Int (ite special 0 raw))
(define-fun detail () Int (+ ordinary (ite (and special scanned) actual 0)))
(define-fun summary () Int (+ raw (ite (and special scanned) (- actual raw) 0)))
; The lexical interval falls inside the wider date guard.
(assert (=> lexical scanned))
(push)(assert (distinct summary actual))(check-sat)(pop)
(push)(assert (distinct detail actual))(check-sat)(pop)
(push)(assert (not valid))(assert (> (+ detail summary) 0))(check-sat)(pop)
(push)(assert special)(assert (= raw 1))(assert (= actual 0))
(check-sat)(get-value (raw actual summary t now))(pop)
(push)(assert special)(assert (= raw 0))(assert (= actual 1))
(check-sat)(get-value (raw actual summary t now))(pop)
(push)(assert special)(assert (= raw 1))(assert (= actual 1))(assert (> (+ raw actual) 1))
(check-sat)(get-value (raw actual detail summary))(pop)
