
; Retired diagnostic listener 5e9edd6eb. Distinct responses, each accepted
; once. An accepted response increments the sequence before reading its body.
; Assume exact integers within the JavaScript safe integer range and a live
; listener until stop. Timing ties are legal; acceptance does not break ties
; by request identity. Do not infer request order from completion order.
(set-logic QF_LIA)
(declare-const seq Int)
(declare-const oldStart Int)
(declare-const newStart Int)
(declare-const live Bool)
(declare-const newer Bool)
(declare-const closed Bool)
(assert (and (>= seq 0) (< seq 9007199254740989) (>= oldStart 0) (>= newStart 0)))
(define-fun accept ((start Int) (latest Int)) Bool (and live (>= start latest)))
(define-fun ticket () Int (+ seq 1))
(define-fun epoch () Int (+ ticket (ite newer 1 0) (ite closed 1 0)))
(define-fun publish () Bool (and live (not closed) (= epoch ticket)))

(echo "01 An already pending body cannot overwrite a later accepted event")
(push)
(assert (and newer publish))
(check-sat)
(pop)

(echo "02 A stopped listener cannot publish an in-flight response")
(push)
(assert (and closed publish))
(check-sat)
(pop)

(echo "03 A strictly older response cannot supersede the latest observed start")
(push)
(assert (and (< oldStart newStart) (accept oldStart newStart)))
(check-sat)
(pop)

(echo "04 A newer accepted event must change the pending ticket")
(push)
(assert (and newer (= ticket epoch)))
(check-sat)
(pop)

(echo "05 Tied starts allow an older request arriving last to be accepted")
(push)
(assert (and (= oldStart newStart 0) (accept oldStart newStart) publish))
(check-sat)
(get-value (oldStart newStart live ticket epoch publish))
(pop)

(echo "06 Without a newer accepted event an open listener may publish")
(push)
(assert (and (> newStart oldStart) (accept newStart oldStart) publish))
(check-sat)
(get-value (oldStart newStart ticket epoch publish))
(pop)
