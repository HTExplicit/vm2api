; The database page supplies ordered rows 0..n-1 according to its own
; (created_at,id) collation. One merge step consumes a head from exactly one
; source. The UI projection leaves time, flight status, identity, and source
; observations unchanged. Individual checks prove the base and inductive steps.
(set-logic ALL)
(declare-const n Int)(declare-const m Int)(declare-const cap Int)
(declare-const d Int)(declare-const l Int)(declare-const chooseLive Bool)
(assert (and (>= n 0) (>= m 0) (> cap 0) (<= 0 d n) (<= 0 l m) (<= (+ d l) cap)))
(define-fun canStep () Bool (and (< (+ d l) cap) (or (< d n) (< l m))))
(define-fun takeLive () Bool (and (< l m) (or (= d n) chooseLive)))
(define-fun nextD () Int (ite (and canStep (not takeLive)) (+ d 1) d))
(define-fun nextL () Int (ite (and canStep takeLive) (+ l 1) l))
(declare-const i Int)
(define-fun visible ((rank Int) (count Int)) Bool (and (<= 0 rank) (< rank count)))

(echo "01 UNSAT empty selection contains a stored row")
(push)(assert (visible i 0))(check-sat)(pop)
(echo "02 UNSAT an admissible step duplicates a head or consumes neither")
(push)(assert canStep)(assert (distinct (+ nextD nextL) (+ d l 1)))(check-sat)(pop)
(echo "03 UNSAT induction step exceeds the page or either input")
(push)(assert (or (> (+ nextD nextL) cap) (> nextD n) (> nextL m)))(check-sat)(pop)
(echo "04 UNSAT newly visible database row differs from the next database head")
(push)(assert (and (visible i nextD) (not (visible i d)) (distinct i d)))(check-sat)(pop)
(echo "05 UNSAT consuming a live row moves the database cursor")
(push)(assert (and canStep takeLive (distinct d nextD)))(check-sat)(pop)
(echo "06 UNSAT an emitted database row is lost from the next prefix")
(push)(assert (and (visible i d) (not (visible i nextD))))(check-sat)(pop)
(echo "07 UNSAT valid database rank occurs on both sides of the resume boundary, or neither")
(push)(assert (and (<= 0 i) (< i n)))
(assert (= (visible i d) (>= i d)))(check-sat)(pop)
(echo "08 SAT a different client collation emits database rank one before zero and the exclusive cursor skips zero")
(push)(assert (and (= n 2) (= cap 2) (= l 1) (= d 1)))
(declare-const clientRank (Array Int Int))
(assert (distinct (select clientRank 0) (select clientRank 1)))
(define-fun oldFirst () Int (ite (< (select clientRank 0) (select clientRank 1)) 0 1))
(assert (and (<= 0 i) (< i n) (distinct i oldFirst) (not (> i oldFirst))))
(check-sat)(get-value (i oldFirst (select clientRank 0) (select clientRank 1)))(pop)

; Cursor comparisons are strict comparisons of two stored text ranks. Numeric
; clock conversion can return a lower *textual* rank for an offset timestamp.
(declare-const timeRank Int)(declare-const idRank Int)(declare-const converted Int)
(define-fun older ((t Int)(k Int)(ct Int)(ck Int)) Bool (or (< t ct) (and (= t ct) (< k ck))))
(define-fun resumesHead () Bool
  (ite (> converted timeRank) (older timeRank idRank converted idRank)
                              (older timeRank idRank timeRank (+ idRank 1))))
(echo "09 UNSAT row excluded by either verified upper cursor bound")
(push)(assert (not resumesHead))(check-sat)(pop)
(echo "10 SAT incrementing the UTC instant can still sort before the stored offset text")
(push)(assert (< converted timeRank))(assert (not (older timeRank idRank converted idRank)))
(check-sat)(get-value (converted timeRank idRank))(pop)

; Deduplication starts with all persisted request IDs, including displaced
; ones. A non-matching live version cannot claim an ID before its matching version.
(declare-const persisted Bool)(declare-const earlierMatches Bool)(declare-const laterMatches Bool)
(define-fun earlierKept () Bool (and (not persisted) earlierMatches))
(define-fun laterKept () Bool (and (not persisted) (not earlierKept) laterMatches))
(echo "11 UNSAT persisted observation is replaced by either live duplicate")
(push)(assert (and persisted (or earlierKept laterKept)))(check-sat)(pop)
(echo "12 UNSAT earlier rejected version hides the first eligible duplicate")
(push)(assert (and (not persisted) (not earlierMatches) laterMatches (not laterKept)))(check-sat)(pop)

; A normalized name has a base ID and optional tier. Zero base means unknown;
; a bare Gemini echo is compatible with either explicit tier of the same base.
(declare-datatypes () ((Name (name (base Int) (gemini Bool) (tier Int)))))
(define-fun compareNames ((a Name)(b Name)) Int
  (ite (or (= (base a) 0) (= (base b) 0)) -1
    (ite (and (= (base a) (base b)) (or (= (tier a) (tier b))
      (and (gemini a) (gemini b) (or (= (tier a) 0) (= (tier b) 0))))) 0 1)))
(declare-const a Name)(declare-const b Name)(declare-const c Name)
(echo "13 UNSAT model comparison depends on argument direction")
(push)(assert (distinct (compareNames a b) (compareNames b a)))(check-sat)(pop)
(echo "14 UNSAT missing basename produces a redirect or match")
(push)(assert (= (base a) 0))(assert (distinct (compareNames a b) -1))(check-sat)(pop)
(echo "15 SAT compatibility with a bare echo is not transitive between two explicit tiers")
(push)(assert (= a (name 1 true 1)))(assert (= b (name 1 true 0)))(assert (= c (name 1 true 2)))
(assert (and (= (compareNames a b) 0) (= (compareNames b c) 0) (= (compareNames a c) 1)))
(check-sat)(get-value (a b c))(pop)

; List labels may use the historical routing name only for a missing request.
; The upstream-return column has no such fallback; separately stored sent
; observations do not contribute to it.
(declare-datatypes () ((Observed absent (known (model String)))))
(declare-const request Observed)(declare-const route Observed)(declare-const sent Observed)(declare-const reply Observed)
(define-fun requestLabel () Observed (ite (= request absent) route request))
(define-fun returnedLabel () Observed reply)
(echo "16 UNSAT known request label changes to routed name")
(push)(assert (and (distinct request absent) (distinct requestLabel request)))(check-sat)(pop)
(echo "17 SAT filling a missing upstream observation from the sent name creates a fabricated return")
(push)(assert (= reply absent))(assert (distinct sent absent))(assert (distinct sent returnedLabel))
(check-sat)(get-value (sent reply))(pop)

; A known log timestamp in the representable range is used even at epoch zero.
(declare-const clockKnown Bool)(declare-const loggedMs Int)(declare-const readMs Int)
(define-fun startMs () Int (ite clockKnown loggedMs readMs))
(define-fun elapsed () Int (ite (> readMs startMs) (- readMs startMs) 0))
(echo "18 UNSAT valid past start time plus displayed duration disagrees with observation time")
(push)(assert (and clockKnown (<= loggedMs readMs) (distinct (+ startMs elapsed) readMs)))(check-sat)(pop)
(echo "19 SAT using a truthy fallback erases elapsed time at epoch zero")
(push)(assert (and clockKnown (= loggedMs 0) (> readMs 0) (distinct elapsed 0)))
(check-sat)(get-value (startMs readMs elapsed))(pop)
