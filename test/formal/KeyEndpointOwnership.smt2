; Normalized endpoint IDs form a unique primary key. The owner predicate is
; arbitrary, so the proof also covers platform, tenant and unrestricted scopes.
(set-logic ALL)
(declare-sort Id 0)
(declare-sort Owner 0)
(declare-datatypes () ((Row absent (present (owner Owner)))))
(declare-datatypes () ((Decision ok (missing (missingId Id)) (foreignOwner (foreignId Id)))))
(declare-fun accepts (Owner) Bool)
(declare-const inventory (Array Id Row))
(declare-const allowed (Array Id Bool))
(declare-const direct Id)
(declare-const hasDirect Bool)
(declare-const id Id)
(declare-const other Id)
(declare-const replacement Row)
(declare-const prior Decision)
(define-fun wanted ((i Id)) Bool (or (select allowed i) (and hasDirect (= i direct))))
(define-fun projected ((i Id)) Row (ite (wanted i) (select inventory i) absent))
(define-fun check ((d Decision) (i Id) (row Row)) Decision
  (ite (distinct d ok) d
    (ite (= row absent) (missing i) (ite (accepts (owner row)) ok (foreignOwner i)))))

; Both folds start at ok. If the results agree on any prefix, this step
; preserves equality for the next requested ID, hence for any finite list.
(push)
(assert (wanted id))
(assert (distinct (check prior id (select inventory id)) (check prior id (projected id))))
(check-sat)
(pop)

; A direct binding can be the only reference to this ID.
(push)
(assert hasDirect)
(assert (not (select allowed direct)))
(assert (distinct (projected direct) (select inventory direct)))
(check-sat)
(pop)

; Validation reports the first error in policy order.
(push)
(assert (distinct prior ok))
(assert (distinct prior (check prior id (projected id))))
(check-sat)
(pop)

; Adding, deleting or transferring an unrelated row cannot change this check.
(push)
(assert (distinct id other))
(assert (distinct (check prior id (select (store inventory other replacement) id))
                  (check prior id (select inventory id))))
(check-sat)
(pop)

; Deduplicating the query parameters cannot change repeated validation steps.
(push)
(define-fun first () Decision (check prior id (projected id)))
(assert (distinct first (check first id (projected id))))
(check-sat)
(pop)

; Filtering by the allowlist alone loses an otherwise valid direct binding.
(push)
(assert hasDirect)
(assert (not (select allowed direct)))
(assert (= (check ok direct (select inventory direct)) ok))
(assert (distinct (check ok direct absent) (check ok direct (projected direct))))
(check-sat)
(get-value ((check ok direct absent) (check ok direct (projected direct))))
(pop)

; Discarding a selected foreign row changes the reported denial.
(push)
(assert (wanted id))
(assert (= (check ok id (projected id)) (foreignOwner id)))
(assert (distinct (check ok id absent) (check ok id (projected id))))
(check-sat)
(get-value ((check ok id absent) (check ok id (projected id))))
(pop)

; Traversing query rows instead of the policy can change the first error.
(push)
(assert (distinct id other))
(assert (= (check ok id (select inventory id)) (missing id)))
(assert (= (check ok other (select inventory other)) (foreignOwner other)))
(assert (distinct (check (check ok id (select inventory id)) other (select inventory other))
                  (check (check ok other (select inventory other)) id (select inventory id))))
(check-sat)
(get-value ((check ok id (select inventory id)) (check ok other (select inventory other))))
(pop)
