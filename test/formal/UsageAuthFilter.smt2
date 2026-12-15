; Stored-field prefilter. NULL and empty codes share kind 0, the five
; ingress codes are kind 1, any other code is kind 2. Status -1 denotes
; SQL NULL. Text-dependent classification is still performed separately.
(set-logic QF_LIA)
(declare-const status Int)
(declare-const code Int)
(declare-const vm Bool)
(declare-const api Bool)
(declare-const cancelled Bool)
(assert (and (>= status -1) (<= 0 code) (<= code 2)))
(define-fun ingress () Bool (= code 1))
(define-fun absent () Bool (= code 0))
(define-fun auth-status () Bool (or (= status 401) (= status 403)))
(define-fun upstream () Bool (or vm api))
(define-fun ignored () Bool (and cancelled (or (< status 400) (= status 499))))
(define-fun sql-muted () Bool
  (ite auth-status (and (not vm) (not api) (< code 2)) (and (not ignored) ingress)))
(define-fun expected () Bool
  (and (not ignored) (not (and auth-status upstream))
       (or ingress (and absent auth-status))))
; SQL WHERE accepts TRUE alone. In the previous negative predicate a
; comparison with a NULL status, empty code and no slot propagated UNKNOWN.
(define-fun old-unknown () Bool (and (= status -1) absent (not vm)))
(define-fun old-visible () Bool
  (not (or old-unknown ingress (and auth-status absent (not vm)))))
(define-fun visible () Bool (not sql-muted))

(echo "01 The SQL partition agrees with the independent routing rule")
(push)
(assert (distinct expected sql-muted))
(check-sat)
(pop)

(echo "02 An explicitly different error code cannot be prefiltered")
(push)
(assert (and (= code 2) sql-muted))
(check-sat)
(pop)

(echo "03 Client cancellations survive stale authentication codes")
(push)
(assert (and ignored sql-muted))
(check-sat)
(pop)

(echo "04 Missing status and code are insufficient grounds to drop a receipt")
(push)
(assert (and (= status -1) absent sql-muted))
(check-sat)
(pop)

(echo "05 An upstream authentication failure remains available for classification")
(push)
(assert (and auth-status upstream sql-muted))
(check-sat)
(pop)

(echo "06 An ordinary ingress rejection is still hidden")
(push)
(assert (and auth-status (not upstream) (or absent ingress) visible))
(check-sat)
(pop)

(echo "07 Changes to the old selection are confined to the three corrected cases")
(push)
(assert (and (distinct old-visible visible) (not old-unknown) (not ignored) (not (and auth-status upstream))))
(check-sat)
(pop)

(echo "08 The old filter lost a receipt through SQL UNKNOWN")
(push)
(assert (and old-unknown (not cancelled) (not api) (not old-visible) visible))
(check-sat)
(get-value (status code vm api old-visible visible))
(pop)

(echo "09 A slotless API route can return a credential error")
(push)
(assert (and (= status 401) absent (not vm) api (not old-visible) visible))
(check-sat)
(get-value (status code vm api old-visible visible))
(pop)

(echo "10 An earlier ingress code can survive on an ignored cancellation")
(push)
(assert (and (= status 499) cancelled ingress (not old-visible) visible))
(check-sat)
(get-value (status code cancelled old-visible visible))
(pop)
