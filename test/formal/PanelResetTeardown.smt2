
; Both routes pass the configured project root to the runtime. Only a
; keep-mode reset retains the subscription. A wrapper can reject the
; operation or request confirmation. Model follows the returned ok flag,
; assuming a truthful wrapper and runtime. It does not verify Docker state.
(set-logic QF_LIA)
(declare-const keep Bool)(declare-const subscription Bool)(declare-const allowed Bool)
(declare-const requireAck Bool)(declare-const acknowledged Bool)(declare-const stopped Bool)
(declare-const project Int)(declare-const configObject Int)
(assert (and (> project 0) (distinct project configObject)))
(define-fun wrapped () Bool (and (not keep) subscription))
(define-fun invoke () Bool (or (not wrapped) allowed))
(define-fun needAck () Bool (and wrapped requireAck))
(define-fun destroyOk () Bool (and invoke stopped (or (not needAck) acknowledged)))
(define-fun removeProfile () Bool (and destroyOk (not keep)))
(define-fun oldRoot () Int (ite keep 0 configObject))

(echo "01 A rejected subscription wrapper prevents slot recreation")
(push)
(assert (and wrapped (not allowed) destroyOk))
(check-sat)
(pop)

(echo "02 An unsuccessful stop leaves the browser profile intact")
(push)
(assert (and (not stopped) removeProfile))
(check-sat)
(pop)

(echo "03 When the wrapper requires confirmation, missing confirmation blocks cleanup")
(push)
(assert (and needAck (not acknowledged) destroyOk))
(check-sat)
(pop)

(echo "04 Keep mode skips the wrapper and preserves profile ownership")
(push)
(assert (and keep (or wrapped (not invoke) removeProfile)))
(check-sat)
(pop)

(echo "05 A traits reset with subscription cannot release resources without invoking its wrapper")
(push)
(assert (and (not keep) subscription removeProfile (not wrapped)))
(check-sat)
(pop)

(echo "06 Passing the subscription as the second positional argument loses the project root")
(push)
(assert (and wrapped (distinct project oldRoot)))
(check-sat)
(get-value (project configObject oldRoot wrapped))
(pop)

(echo "07 Skipping a denying wrapper could bypass the intended refusal")
(push)
(assert (and wrapped (not allowed) stopped (not destroyOk)))
(check-sat)
(get-value (allowed invoke stopped destroyOk))
(pop)
