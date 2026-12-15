
; Logical exits are positive integers. 0 also represents a supplied blank
; or invalid value, which suppresses the fallback. -1 means absent or null.
; An RPC attempt consumes the prior entry before sending. This is not a
; statement about network delivery, lease id reuse or cache eviction.
(set-logic QF_LIA)
(declare-const captured Int)
(declare-const later Int)
(declare-const snake Int)
(declare-const camel Int)
(declare-const switched Bool)
(declare-const failed Bool)
(declare-const timeout Bool)
(assert (and (>= captured 0) (>= later 0) (>= snake -1) (>= camel -1)))
(define-fun forwarding () Bool (or switched failed timeout))
(define-fun report ((entry Int) (a Int) (b Int) (send Bool)) Int
  (ite (>= a 0) a (ite (>= b 0) b (ite send entry 0))))
(define-fun out () Int (report captured snake camel forwarding))
(define-fun absent () Bool (and (= snake -1) (= camel -1)))
(define-fun afterTake () Int (ite (> captured 0) 0 captured))

(echo "01 Failures and switches use the original exit without an override")
(push)
(assert (and forwarding absent (distinct out captured)))
(check-sat)
(pop)

(echo "02 The snake-case field takes precedence even if blank")
(push)
(assert (and (>= snake 0) (distinct out snake)))
(check-sat)
(pop)

(echo "03 The alternate name is used only when the primary field is absent")
(push)
(assert (and (< snake 0) (>= camel 0) (distinct out camel)))
(check-sat)
(pop)

(echo "04 Successful and aborted releases suppress implicit attribution")
(push)
(assert (and (not forwarding) absent (distinct out 0)))
(check-sat)
(pop)

(echo "05 A second implicit release has no stored exit")
(push)
(assert (distinct (report afterTake -1 -1 true) 0))
(check-sat)
(pop)

(echo "06 Live lookup at release time can return the wrong owner")
(push)
(assert (and absent timeout (> captured 0) (> later 0) (distinct captured later) (distinct out (report later snake camel forwarding))))
(check-sat)
(get-value (captured later out))
(pop)

(echo "07 A truthiness fallback breaks explicit blank overrides")
(push)
(assert (and switched (= snake 0) (< camel 0) (> captured 0) (distinct out captured)))
(check-sat)
(get-value (captured snake out))
(pop)
