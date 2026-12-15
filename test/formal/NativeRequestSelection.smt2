; runApiAttemptBody, native Responses branch. Observe one arbitrary position
; of a value, including any tool history field. The integer denotes its value,
; with a distinct integer reserved by the caller for absent fields. The
; three policy fields have dedicated positions (model, stream, store).
; The snapshots and request stay stable between attempts. Transport and
; downstream normalization of values are outside this model.
(set-logic QF_LIA)
(declare-const explicit Bool)
(declare-const nativeField Int)
(declare-const inboundField Int)
(declare-const position Int)
(declare-const firstModel Int)
(declare-const secondModel Int)
(assert (>= position 0))
(define-fun selected () Int (ite explicit nativeField inboundField))
(define-fun project ((raw Int) (model Int)) Int
  (ite (= position 0) model (ite (= position 1) 1 (ite (= position 2) 0 raw))))
(define-fun first () Int (project selected firstModel))
(define-fun second () Int (project selected secondModel))
(define-fun old () Int (project inboundField secondModel))

(echo "01 An explicit non-policy field survives both selections")
(push)
(assert (and explicit (> position 2) (or (distinct first nativeField) (distinct second nativeField))))
(check-sat)
(pop)

(echo "02 Without explicit input both attempts preserve inbound fields")
(push)
(assert (and (not explicit) (> position 2) (or (distinct first inboundField) (distinct second inboundField))))
(check-sat)
(pop)

(echo "03 Only model substitution can change the projection between attempts")
(push)
(assert (and (distinct first second) (or (distinct position 0) (= firstModel secondModel))))
(check-sat)
(pop)

(echo "04 Both attempts apply streaming and storage policy")
(push)
(assert (or (and (= position 1) (or (distinct first 1) (distinct second 1))) (and (= position 2) (or (distinct first 0) (distinct second 0)))))
(check-sat)
(pop)

(echo "05 Each attempt uses its own selected model")
(push)
(assert (and (= position 0) (or (distinct first firstModel) (distinct second secondModel))))
(check-sat)
(pop)

(echo "06 An older inbound snapshot loses a selected tool field")
(push)
(assert (and explicit (> position 2) (distinct old second)))
(check-sat)
(get-value (position nativeField inboundField old second))
(pop)

(echo "07 A change of account can intentionally change the outgoing model")
(push)
(assert (distinct first second))
(check-sat)
(get-value (position firstModel secondModel first second))
(pop)
