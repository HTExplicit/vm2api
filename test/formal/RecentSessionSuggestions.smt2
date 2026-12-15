; Times are ranks in the database's timestamp ordering. A retained hit is the
; largest eligible time for its group among the newest probe rows. The SQL
; fast path checks distinct winning times; otherwise the exact query runs.
(set-logic QF_LIA)
(declare-const floor Int)
(declare-const omitted Int)
(declare-const nth Int)
(declare-const first Int)
(declare-const second Int)
(declare-const n Int)
(declare-const probe-count Int)
(declare-const history-count Int)
(declare-const capacity Int)
(assert (> n 0))
(assert (<= omitted floor))

; The N+1 group has a lower maximum than the Nth and contains a sample row.
; Its maximum is itself a witness above or at the floor of the sample.
(declare-const next-group Int)
(push)
(assert (and (>= next-group floor) (> nth next-group) (<= nth floor)))
(check-sat)
(pop)

; An older, unobserved group cannot displace the Nth certified winner.
(push)
(assert (> nth floor))
(assert (>= omitted nth))
(check-sat)
(pop)

; A later observation of a selected ID cannot increase its observed maximum.
(push)
(assert (>= first nth))
(assert (> nth floor))
(assert (> omitted first))
(check-sat)
(pop)

; Nor can undiscovered rows reverse the strict order of two known winners.
(push)
(assert (> first second))
(assert (>= second nth))
(assert (> nth floor))
(assert (<= first (ite (> omitted second) omitted second)))
(check-sat)
(pop)

; With a partial sample smaller than the exact recent-history cap,
; all eligible rows strictly above its floor fit inside the scoped history.
(declare-const eligible-above Int)
(push)
(assert (and (>= eligible-above 0) (<= eligible-above probe-count) (< probe-count capacity)))
(assert (>= eligible-above capacity))
(check-sat)
(pop)

; A probe returning fewer rows than its LIMIT exhausted the input.
(push)
(assert (and (> capacity 0) (>= history-count 0)))
(assert (= probe-count (ite (< history-count capacity) history-count capacity)))
(assert (< probe-count capacity))
(assert (> history-count probe-count))
(check-sat)
(pop)

; Allowing equality at the probe boundary permits a different newest ID to tie.
(push)
(assert (= nth floor))
(assert (= omitted nth))
(check-sat)
(get-value (nth floor omitted))
(pop)

; Two eligible IDs with the same maximum admit opposite presentation orders.
(push)
(assert (and (= first second) (> first floor)))
(check-sat)
(get-value (first second floor))
(pop)

; Too few distinct eligible IDs may omit a necessary older suggestion.
(push)
(assert (> n 1))
(assert (and (> first floor) (< omitted floor) (= probe-count (- n 1))))
(check-sat)
(get-value (n probe-count first omitted))
(pop)
