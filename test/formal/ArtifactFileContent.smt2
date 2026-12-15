; The descriptor remains associated with the opened file. Content identity is
; considered for a stable byte sequence; observed size changes fail comparison.
; Digest identity uses the hash of the observed stream as an abstract function.
(set-logic ALL)
(declare-const data (Seq Int))
(declare-const other (Seq Int))
(declare-const offset Int)
(declare-const wanted Int)
(declare-const read-a Int)
(declare-const read-b Int)
(declare-const cap Int)
(define-fun minimum ((a Int) (b Int)) Int (ite (< a b) a b))
(assert (and (>= offset 0) (>= wanted 0) (>= cap 0) (>= read-a 0) (>= read-b 0)))

; Consecutive short reads of one requested block concatenate to the same bytes.
(push)
(assert (<= (+ offset read-a read-b) (seq.len data)))
(assert (distinct
  (seq.++ (seq.extract data offset read-a) (seq.extract data (+ offset read-a) read-b))
  (seq.extract data offset (+ read-a read-b))))
(check-sat)
(pop)

; Equal files can have different positive first read lengths.
(push)
(assert (= data other))
(assert (and (< 0 read-a) (< read-a read-b) (<= read-b wanted) (<= wanted (seq.len data))))
(check-sat)
(get-value (read-a read-b wanted))
(pop)

; An incomplete block only advances when fresh bytes were received.
(push)
(assert (and (< offset wanted) (< 0 read-a) (<= read-a (- wanted offset))))
(assert (not (< (- wanted (+ offset read-a)) (- wanted offset))))
(check-sat)
(pop)

; A continuation that accepts zero progress can revisit the very same offset.
(push)
(assert (and (< offset wanted) (= read-a 0) (= offset (+ offset read-a))))
(check-sat)
(get-value (offset wanted read-a))
(pop)

; The first block need not contain the complete prefix.
(push)
(assert (and (< 0 read-a) (< read-a cap) (<= cap (seq.len data))))
(assert (< (seq.len (seq.extract data 0 read-a)) cap))
(check-sat)
(get-value (read-a cap))
(pop)

; Inductive byte-count invariant for copying a prefix across block boundaries.
(define-fun copied () Int (minimum cap offset))
(define-fun take () Int (minimum (- cap copied) read-a))
(push)
(assert (distinct (+ copied take) (minimum cap (+ offset read-a))))
(check-sat)
(pop)

; With the same prior prefix, a complete matched block extends equality.
(declare-const prefix (Seq Int))
(declare-const left-block (Seq Int))
(declare-const right-block (Seq Int))
(push)
(assert (= left-block right-block))
(assert (distinct (seq.++ prefix left-block) (seq.++ prefix right-block)))
(check-sat)
(pop)

; Appending later bytes cannot repair a mismatch at an already compared position.
(declare-const later-left (Seq Int))
(declare-const later-right (Seq Int))
(push)
(assert (and (= (seq.len left-block) (seq.len right-block)) (< offset (seq.len left-block))))
(assert (distinct (seq.nth left-block offset) (seq.nth right-block offset)))
(assert (= (seq.++ left-block later-left) (seq.++ right-block later-right)))
(check-sat)
(pop)

; Legacy bundled manifests may omit both digest and signature. An external
; binary always needs both. The single policy is equivalent to the two former branches.
(declare-const external Bool)
(declare-const explicitly-bundled Bool)
(declare-const digest-present Bool)
(declare-const digest-valid Bool)
(declare-const signature-present Bool)
(declare-const signature-valid Bool)
(define-fun verified-signature () Bool (and signature-present signature-valid))
(define-fun verified-digest () Bool (and digest-present digest-valid))
(define-fun old-policy () Bool
  (ite external (and verified-digest verified-signature)
    (and (=> (or digest-present (and explicitly-bundled signature-present)) verified-digest)
         (=> signature-present verified-signature))))
(define-fun shared-policy () Bool
  (and (=> (or external digest-present (and explicitly-bundled signature-present)) verified-digest)
       (=> (or external signature-present) verified-signature)))
(push)
(assert (distinct old-policy shared-policy))
(check-sat)
(pop)

; A reported zero length is permitted for a readable virtual file. Even equal
; reported lengths do not establish that the observed byte streams agree.
(declare-const left-reported Int)
(declare-const right-reported Int)
(push)
(assert (and (= left-reported 0) (= right-reported 0)))
(assert (and (= (seq.len data) 1) (= (seq.len other) 1)))
(assert (and (= (seq.nth data 0) 0) (= (seq.nth other 0) 1)))
(check-sat)
(get-value (left-reported right-reported data other))
(pop)
