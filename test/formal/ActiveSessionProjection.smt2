; Rank each eligible request by its start time, breaking ties by observation order.
; IDs below are opaque equality classes. Metadata lookup does not affect the rank.
(set-logic QF_LIA)
(declare-const ta Int)(declare-const tb Int)(declare-const tc Int)
(declare-const a Int)(declare-const b Int)(declare-const c Int)
(define-fun prior ((x Int) (i Int) (y Int) (j Int)) Bool
  (or (< x y) (and (= x y) (< i j))))
(define-fun last-time ((x Int) (y Int)) Int (ite (> x y) x y))
(define-fun winner ((x Int) (i Int) (y Int) (j Int)) Int (ite (prior x i y j) j i))
; Merging summaries of runs chooses the same representative under either grouping.
(push)
(assert (distinct
  (winner (last-time ta tb) (winner ta a tb b) tc c)
  (winner ta a (last-time tb tc) (winner tb b tc c))))
(check-sat)(pop)
; A tie within a group preserves the latest observation's metadata.
(push)(assert (= ta tb))(assert (< a b))(assert (distinct (winner ta a tb b) b))(check-sat)(pop)
; Selecting the first request can resolve a different name for the same conversation.
(push)(assert (< ta tb))(assert (distinct a b))(assert (distinct (winner ta a tb b) a))(check-sat)(pop)

; For N eligible observations in G conversations, at most min(G,K) live representatives
; occupy a page of K. Stored rows may occupy more positions and lower that bound.
(declare-const n Int)(declare-const g Int)(declare-const k Int)(declare-const visible Int)
(assert (and (>= n g) (>= g 0) (> k 0) (>= visible 0) (<= visible g) (<= visible k)))
(push)(assert (> (* 4 visible) (* 4 (ite (< n k) n k))))(check-sat)(pop)
(push)(assert (= g 1))(assert (= k 1))(assert (= visible 1))(assert (> (* 4 n) (* 4 visible)))(check-sat)(pop)

; Duplicate session aliases in a request do not change membership. All three live
; session fields use the same selected IDs throughout one page.
(declare-const x Int)(declare-const y Int)(declare-const z Int)
(define-fun matches ((s Int)) Bool (or (= s x) (= s y) (= s z)))
(push)(assert (distinct (or (matches a) (matches b) (matches a)) (or (matches b) (matches a))))(check-sat)(pop)
; A bounded report cannot include even a matching request that begins after its clock.
(push)(assert (<= ta tb))(assert (> tc tb))(assert (and (>= tc ta) (<= tc tb)))(check-sat)(pop)

; Zero represents a missing or empty model name. Lossless projection of both
; observations preserves the mismatch predicate before and after persistence.
(declare-const sent Int)(declare-const reported Int)
(declare-const cachedSent Int)(declare-const cachedReported Int)
(define-fun mismatch ((s Int) (r Int)) Bool (and (distinct s 0) (distinct r 0) (distinct s r)))
(push)(assert (= sent cachedSent))(assert (= reported cachedReported))
  (assert (distinct (mismatch sent reported) (mismatch cachedSent cachedReported)))(check-sat)(pop)
; Dropping just the response name can hide a known mismatch.
(push)(assert (= sent cachedSent))(assert (= cachedReported 0))
  (assert (distinct (mismatch sent reported) (mismatch cachedSent cachedReported)))(check-sat)(pop)

; A retry can supply the selected source only for this request and epoch.
; A running observation uses the report clock as its end and start-to-now as its duration.
(declare-const start Int)(declare-const finish Int)(declare-const attempt Int)(assert (<= start finish))
(define-fun within ((t Int) (end Int) (duration Int)) Bool
  (and (<= t (+ end 1000)) (>= t (- end duration 1000))))
(push)(assert (distinct (within attempt finish (- finish start))
  (and (>= attempt (- start 1000)) (<= attempt (+ finish 1000)))))(check-sat)(pop)
; Joining on request ID alone accepts a stale attempt before the window.
(push)(assert (< attempt (- start 1000)))(assert (not (within attempt finish (- finish start))))(check-sat)(pop)
