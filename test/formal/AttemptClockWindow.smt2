; SQLite's calendar has Julian day < 5,373,485, and input timestamps from the
; application are integral milliseconds. SQLite divides each Julian timestamp
; by 86,400,000 to return a binary64 day. Below 2^23 days the conversion and
; subtraction each round by at most 2^-31 days. The final product is below
; 2^49 milliseconds, so multiplication rounds by at most 1/32 millisecond.
(set-logic ALL)
(declare-const start Int)
(declare-const finish Int)
(declare-const duration Int)
(declare-const missing-duration Bool)
(declare-const start-error Real)
(declare-const finish-error Real)
(declare-const subtract-error Real)
(declare-const multiply-error Real)
(define-fun day-error ((v Real)) Bool (<= (/ (- 1.0) 2147483648) v (/ 1.0 2147483648)))
(assert (and (day-error start-error) (day-error finish-error) (day-error subtract-error)))
(assert (<= (/ (- 1.0) 32) multiply-error (/ 1.0 32)))
(define-fun elapsed () Int (- finish start))
(define-fun measured () Real (+ (to_real elapsed) multiply-error
  (* 86400000 (+ (- finish-error start-error) subtract-error))))
(define-fun rounded () Int (ite (< measured 0)
  (- (to_int (+ (- measured) 0.5))) (to_int (+ measured 0.5))))

; Rounding the elapsed time recovers the integer millisecond on both sides of zero.
(push)(assert (distinct rounded elapsed))(check-sat)(pop)
(define-fun in-window ((delta Int)) Bool
  (and (>= delta (- 1000)) (or missing-duration (<= delta (+ duration 1000)))))
(push)(assert (distinct (in-window rounded)
  (and (<= start (+ finish 1000)) (or missing-duration (>= start (- finish duration 1000))))))
(check-sat)(pop)

; Exact IEEE-754 replay of the old comparisons. Julian milliseconds at
; 2025-01-01T00:00:00Z are 212602449600000. Both attempts lie on inclusive edges.
(define-fun day ((ms Real)) Float64
  (fp.div RNE ((_ to_fp 11 53) RNE ms) ((_ to_fp 11 53) RNE 86400000.0)))
(push)(assert (fp.lt (day 212602449597001.0)
  (fp.sub RNE (day 212602449600001.0) (day 3000.0))))(check-sat)(pop)
(push)(assert (fp.gt (day 212602449601004.0)
  (fp.add RNE (day 212602449600004.0) (day 1000.0))))(check-sat)(pop)
