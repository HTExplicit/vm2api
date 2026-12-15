; Logical SSE lines after UTF-8 decoding and CRLF normalization.
; A frame is a nonempty name and a JSON data line ending in a single LF.
; JSON serialization escapes literal CR and LF within string values.
; The native reader also forwards one empty line, the data-only reader does not.
; Exactly two line endings close a frame. The induction begins after zero events.
(set-logic QF_LIA)
(declare-const dataOnly Bool)
(declare-const emitted Int)
(declare-const dispatched Int)
(declare-const pending Int)
(assert (and (>= emitted 0) (= dispatched emitted) (= pending 0)))
(define-fun forwarded () Int (ite dataOnly 0 1))
(define-fun supplied () Int (ite dataOnly 1 0))
(define-fun endings () Int (+ 1 forwarded supplied))
(define-fun delivered ((n Int)) Int (ite (>= n 2) 1 0))
(define-fun queued ((n Int)) Int (ite (< n 2) (+ pending 1) 0))
(define-fun oldEndings () Int (+ 1 forwarded))

(echo "01 both transports supply exactly one blank separator")
(push)
(assert (distinct endings 2))
(check-sat)
(pop)

(echo "02 each event advances the delivered prefix by exactly one")
(push)
(assert (distinct (+ dispatched (delivered endings)) (+ emitted 1)))
(check-sat)
(pop)

(echo "03 terminal events leave no incomplete record")
(push)
(assert (distinct (queued endings) 0))
(check-sat)
(pop)

(echo "04 the native transport has unchanged framing")
(push)
(assert (and (not dataOnly) (distinct oldEndings endings)))
(check-sat)
(pop)

(echo "05 old data-only framing withholds the terminal event")
(push)
(assert (and dataOnly (= (queued oldEndings) 1) (= (delivered oldEndings) 0)))
(check-sat)
(get-value (dataOnly oldEndings endings))
(pop)

(echo "06 adding a separator unconditionally duplicates native blank lines")
(push)
(assert (and (not dataOnly) (> (+ 1 oldEndings) 2)))
(check-sat)
(get-value (dataOnly forwarded oldEndings endings))
(pop)
