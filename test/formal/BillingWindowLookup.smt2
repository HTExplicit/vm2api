; Each payload stands for a row's entire set of window starts and the optional
; Fable bucket. Match predicates are evaluated for one requested account and VM.
; The three entries store the first matching payload at each specificity.
(set-logic ALL)
(declare-datatypes () ((Slot missing (found (value Int)))))
(declare-datatypes () ((Index (entries (pair Slot) (acct Slot) (vm Slot)))))
(declare-datatypes () ((Result (result (rank Int) (row Slot)))))
(define-fun select-row ((idx Index)) Result
  (ite (distinct (pair idx) missing) (result 3 (pair idx))
  (ite (distinct (acct idx) missing) (result 2 (acct idx))
  (ite (distinct (vm idx) missing) (result 1 (vm idx)) (result 0 missing)))))
(define-fun first ((old Slot) (matches Bool) (data Int)) Slot
  (ite (and (= old missing) matches) (found data) old))
(define-fun append-row ((old Index) (p Bool) (a Bool) (v Bool) (d Int)) Index
  (entries (first (pair old) p d) (first (acct old) a d) (first (vm old) v d)))
(define-fun row-rank ((p Bool) (a Bool) (v Bool)) Int (ite p 3 (ite a 2 (ite v 1 0))))
; Scanning in order replaces the winner only for a strictly higher priority.
(define-fun scan-step ((winner Result) (priority Int) (d Int)) Result
  (ite (> priority (rank winner)) (result priority (found d)) winner))
(define-fun empty () Index (entries missing missing missing))
(declare-const idx Index)
(declare-const p Bool)
(declare-const a Bool)
(declare-const v Bool)
(declare-const d Int)
(declare-const other Int)
(echo "01 empty scan and empty index agree")
(push)(assert (distinct (select-row empty) (result 0 missing)))(check-sat)(pop)
(echo "02 one appended row preserves scan/index equality for every prior state and all matches")
(push)(assert (distinct (select-row (append-row idx p a v d))
                       (scan-step (select-row idx) (row-rank p a v) d)))(check-sat)(pop)
(echo "03 an exact pair wins over account and VM fallback even when seen last")
(push)(assert (distinct (select-row (append-row (entries missing (found other) (found other)) true true true d))
                       (result 3 (found d))))(check-sat)(pop)
(echo "04 two eligible fallback windows in the opposite order can yield different bills")
(define-fun twice ((left Int) (right Int)) Result
  (select-row (append-row (append-row empty false true false left) false true false right)))
(push)(assert (distinct (twice d other) (twice other d)))(check-sat)(get-value (d other))(pop)

; The quota helper maps each recognized reset to an integer millisecond start.
; A missing reset uses the rolling report. Rolling snapshots have their usual TTL.
(declare-const reset Int)
(declare-const duration Int)
(declare-const before Int)
(declare-const after Int)
(assert (> duration 0))
(define-fun start ((t Int)) Int (ite (< t reset) (- reset duration) reset))
(echo "05 a window starts at its reset exactly at the boundary")
(push)(assert (distinct (start reset) reset))(check-sat)(pop)
(echo "06 an effective-start cache key changes on crossing a recognized positive-duration reset")
(push)(assert (and (< before reset) (>= after reset) (= (start before) (start after))))(check-sat)(pop)
(echo "07 a raw reset alone can name two different report intervals")
(push)(assert (and (< before reset) (= after reset) (distinct (start before) (start after))))
(check-sat)(get-value (before reset duration (start before) (start after)))(pop)
(echo "08 two instants on the same side of a reset yield the same aligned start")
(push)(assert (and (= (< before reset) (< after reset)) (distinct (start before) (start after))))(check-sat)(pop)
(declare-datatypes () ((Fable disabled rolling (aligned (f-start Int)))))
(echo "09 an invalid supplied Fable reset and an absent Fable reset require distinct keys")
(push)(assert (= rolling disabled))(check-sat)(pop)

; The shared snapshot key contains the reporting day and the ordered normalized
; scope. The loader consumes the same captured inputs. This abstracts the
; cache's serialized/hash identity as collision-free and the database as fixed.
(declare-datatypes () ((Key (key (day Int) (ordered-scope Int)))))
(declare-const first-day Int)
(declare-const next-day Int)
(declare-const first-scope Int)
(declare-const next-scope Int)
(echo "10 the same complete key entails the same reporting day and ordered scope")
(push)(assert (and (= (key first-day first-scope) (key next-day next-scope))
                   (or (distinct first-day next-day) (distinct first-scope next-scope))))(check-sat)(pop)
(echo "11 a key omitting the reporting day can serve the preceding day's totals inside its TTL")
(push)(assert (and (= first-scope next-scope) (= next-day (+ first-day 1))))(check-sat)
(get-value (first-day next-day first-scope next-scope))(pop)
(declare-const bills (Array Key Int))
(echo "12 rereading mutable scope after key creation can publish a different bill")
(push)(assert (and (distinct first-scope next-scope)
  (distinct (select bills (key first-day first-scope)) (select bills (key first-day next-scope)))))
(check-sat)(get-value (first-scope next-scope))(pop)
