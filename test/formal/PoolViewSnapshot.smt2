; A pool's metadata and member set are versioned together. We assume each
; SELECT sees one MVCC snapshot and successful commits publish complete rows.
; This does not assert that a reply is the newest state when it reaches a client.
(set-logic ALL)
(declare-datatypes () ((Pool (pool (label Int) (enabled Bool) (members (Array Int Bool))))))
(declare-const old Pool)
(declare-const updated Pool)
(declare-const published Bool)
(declare-const slot Int)
(define-fun visible () Pool (ite published updated old))
(define-fun readPool ((version Pool)) Pool
  (pool (label version) (enabled version) (members version)))
(define-fun splitRead () Pool (pool (label old) (enabled old) (members visible)))
; Two round trips can produce a combination no committed state ever contained.
(push)(assert published)(assert (distinct (label old) (label updated)))
(assert (distinct (select (members old) slot) (select (members updated) slot)))
(assert (distinct splitRead old))(assert (distinct splitRead updated))
(check-sat)(get-value ((label splitRead) (label updated) (select (members splitRead) slot) (select (members old) slot)))(pop)
; With a single snapshot, both fields agree on every key, including an empty roster.
(push)(assert (distinct (readPool visible) old))(assert (distinct (readPool visible) updated))(check-sat)(pop)
(push)(assert (distinct (select (members (readPool visible)) slot) (select (members visible) slot)))(check-sat)(pop)
; A write captures its view before releasing the parent row. A subsequent
; commit may replace that row before the caller resumes.
(declare-const next Pool)
(declare-const second Bool)
(define-fun outside () Pool (ite second next updated))
(define-fun reply () Pool (ite published (readPool updated) old))
(push)(assert published)(assert (distinct reply updated))(check-sat)(pop)
(push)(assert (not published))(assert (distinct reply old))(check-sat)(pop)
(push)(assert published)(assert second)(assert (distinct (label next) (label updated)))
(assert (distinct reply outside))(check-sat)(get-value ((label reply) (label outside)))(pop)

; Binding lookup is a projection of the relation onto the visible keys.
; A null key marks a default name row and cannot confer membership.
(declare-const keys (Array Int Bool))
(declare-const grants (Array Int (Array Int Bool)))
(declare-const key Int)
(declare-const pid Int)
(declare-const nameOnly Bool)
(define-fun bound () Bool (select (select grants key) pid))
(define-fun projection () Bool (and (select keys key) bound (not nameOnly)))
(push)(assert (not (select keys key)))(assert projection)(check-sat)(pop)
(push)(assert (select keys key))(assert (not nameOnly))(assert (distinct projection bound))(check-sat)(pop)
(push)(assert nameOnly)(assert projection)(check-sat)(pop)
; A view with no explicit default can inherit a binding, a legacy pool
; or the first allowed pool. Zero denotes absence here.
(declare-const explicit Int)
(declare-const primary Int)
(declare-const legacy Int)
(declare-const first Int)
(define-fun fallback ((a Int) (b Int)) Int (ite (= a 0) b a))
(define-fun chosen () Int (fallback explicit (fallback primary (fallback legacy first))))
(push)(assert (distinct explicit 0))(assert (distinct chosen explicit))(check-sat)(pop)
(push)(assert (= explicit 0))(assert (distinct primary 0))(assert (distinct chosen primary))(check-sat)(pop)
(push)(assert (= explicit 0))(assert (= primary 0))(assert (distinct legacy 0))
(assert (distinct chosen legacy))(check-sat)(pop)
