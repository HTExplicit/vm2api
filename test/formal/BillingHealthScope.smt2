; A synchronous live billing report may share its unfiltered request-health
; snapshot across account scopes. Time is integral milliseconds.
(set-logic QF_LIA)
(declare-const ttl Int)(assert (> ttl 0))
(declare-const observed Int)(declare-const base-ready Int)
(declare-const scope-ready Int)(declare-const read-at Int)
(assert (and (<= observed base-ready) (<= base-ready scope-ready) (<= scope-ready read-at)))
(define-fun base-end () Int (+ base-ready ttl))
(define-fun ordinary-end () Int (+ scope-ready ttl))
(define-fun scope-end () Int (ite (< base-end ordinary-end) base-end ordinary-end))
(push)(assert (< read-at scope-end))(assert (>= read-at base-end))(check-sat)(pop)
(push)(assert (= read-at base-end))(assert (< read-at scope-end))(check-sat)(pop)
; An independent report TTL can otherwise extend a chart across its original deadline.
(push)(assert (< base-ready scope-ready))(assert (< scope-ready base-end))
(assert (= read-at base-end))(assert (< read-at ordinary-end))(check-sat)(pop)
; Bucket numbers for accepted, millisecond-resolution timestamps stay within bounds.
(declare-const start Int)(declare-const stamp Int)(declare-const slots Int)
; Abstract the time translation and use a fixed positive width within this check.
(assert (> slots 0))(assert (and (<= start stamp) (<= stamp (+ start (* 60000 slots)))))
(define-fun bucket () Int (ite (= stamp (+ start (* 60000 slots))) (- slots 1) (div (- stamp start) 60000)))
(push)(assert (or (< bucket 0) (>= bucket slots)))(check-sat)(pop)
(push)(assert (= stamp (+ start (* 60000 slots))))(assert (distinct bucket (- slots 1)))(check-sat)(pop)
