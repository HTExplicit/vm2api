; One canonical record, one explicit deletion and one later creation.
; The watcher has received the new notification. A restart during a pending
; deletion can see the replacement when it seeds its mtime baselines.
; A submitted DELETE succeeds before the next INSERT. For an unsent delete
; the watch replaces the request and a surviving database row stays guarded.
; There are no concurrent external database writes after the guarded INSERT.
(set-logic QF_LIA)
(declare-const phase Int) ; 0 queued, 1 submitted, 2 acknowledged
(declare-const initial Int)
(declare-const created Int)
(declare-const stored Int)
(declare-const hasRow Bool)
(declare-const rightRoot Bool)
(declare-const registeredAfterCreation Bool)
(declare-const named Bool)
(declare-const foundInScan Bool)
(assert (and (<= 0 phase) (<= phase 2)))
(assert (and (> initial 0) (>= created 0) (>= stored 0)))
(define-fun pending () Bool (< phase 2))
(define-fun delivered () Bool (or named foundInScan))
(define-fun inScope () Bool (or pending (not registeredAfterCreation)))
(define-fun covered () Bool (and delivered inScope))
(define-fun oldBaseline () Int
  (ite (not rightRoot) initial (ite registeredAfterCreation created 0)))
(define-fun oldSeen () Bool (and delivered (> created oldBaseline)))
; An absent baseline is lower than every timestamp in this domain.
(define-fun cleared () Int (- 1))
(define-fun seeded () Bool (and registeredAfterCreation (not pending)))
(define-fun baseline () Int (ite seeded created cleared))
(define-fun observed () Bool (and delivered (> created baseline)))
(define-fun sent () Bool (or (> phase 0) (not observed)))
(define-fun survives () Bool (and hasRow (not sent)))
(define-fun applied () Bool (and observed (or (not survives) (> created stored))))
(define-fun kept () Bool (and survives (not applied)))
; 1. A standalone watcher can ignore a same-time recreation before delete ACK.
(push)
(assert (and (= phase 1) (not rightRoot) (not registeredAfterCreation) named (= initial created) (not oldSeen) applied))
(check-sat)
(get-value (phase initial created oldBaseline oldSeen applied))
(pop)
; 2. Registering the root alone leaves the reseeding race.
(push)
(assert (and rightRoot registeredAfterCreation (= phase 1) foundInScan (> created initial) (not oldSeen) applied))
(check-sat)
(get-value (phase initial created oldBaseline oldSeen applied))
(pop)
; 3. Using zero to represent a missing baseline loses a real epoch timestamp.
(push)
(assert (and rightRoot (= phase 2) (= created 0) covered (not oldSeen) applied))
(check-sat)
(get-value (created oldBaseline baseline oldSeen applied))
(pop)
; 4. Every covered recreation produces a guarded upsert.
(push)
(assert (and covered (not observed)))
(check-sat)
(pop)
; 5. A submitted deletion cannot swallow a later observed recreation.
(push)
(assert (and covered (> phase 0) (not applied)))
(check-sat)
(pop)
; 6. A queued deletion is canceled without overwriting an equal or newer row.
(push)
(assert (and (= phase 0) delivered hasRow (>= stored created) (not kept)))
(check-sat)
(pop)
; 7. A covered delivery always leaves exactly one of the two allowed row values.
(push)
(assert (and covered (= applied kept)))
(check-sat)
(pop)
; 8. An absent row or a strictly older one never suppresses a notified file.
(push)
(assert (and covered (or (not hasRow) (< stored created)) (not applied)))
(check-sat)
(pop)
; 9. There is no guarantee for a recreation the watcher never learns about.
(push)
(assert (and (not named) (not foundInScan) (= phase 1) (not applied) (not kept)))
(check-sat)
(get-value (phase named foundInScan delivered applied kept))
(pop)
; 10. Normal startup is different: do not replay an untouched existing file.
(push)
(assert (and registeredAfterCreation (not pending) observed))
(check-sat)
(pop)
; 11. Even a named replay after late registration cannot prove that a file
; predating this new session is the result of a recreation.
(push)
(assert (and (= phase 2) registeredAfterCreation named (not observed) (not applied)))
(check-sat)
(get-value (phase registeredAfterCreation named baseline created observed))
(pop)
