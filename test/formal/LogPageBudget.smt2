; One read of listBatch and _listBatchPgAsync. Both consume a prefix of a
; descending sequence with unique (created_at,id). Ranks start at 1.
(set-logic QF_LIA)
(declare-const n Int)
(declare-const scanned Int)
(declare-const matched Int)
(assert (and (<= 1 n) (<= n 100) (<= 0 scanned) (< scanned 2000)
             (<= 0 matched) (<= matched n) (<= matched scanned)))
(define-fun goal () Int (+ n 1))
(define-fun remaining () Int (- 2000 scanned))
(define-fun deficit () Int (- goal matched))
; The direct read after a dense partial page either replaces a single
; miss or covers up to twice the deficit. A sparse key scan, when used,
; has its own bounds in LogSparseRefetch and LogProjectedChunks.
(define-fun refill () Bool
  (and (= scanned goal) (> matched 0) (or (= deficit 1) (>= matched deficit))))
(declare-const after-prefix Bool)
(assert (=> after-prefix (and (= matched 0) (>= scanned goal))))
(define-fun batch () Int
  (ite (or (= scanned 0) after-prefix) goal
    (ite refill (ite (= deficit 1) 1 (* 2 deficit)) 500)))
(define-fun want () Int (ite (< remaining batch) remaining batch))
(declare-const winners Int)
(declare-const consumed Int)
(declare-const last-visible Int)
(declare-const lookahead Int)
(declare-const exhausted Bool)
(assert (and (<= 0 consumed) (<= consumed 2000) (<= 0 winners)
             (<= winners consumed) (<= winners goal)))
(assert (=> (> winners n)
  (and (<= n last-visible) (< last-visible lookahead) (<= lookahead consumed))))
; Rank zero denotes end-of-data. On a scan cap we have already returned
; every accepted row through consumed. With a lookahead we must revisit it.
(define-fun cursor () Int (ite (> winners n) last-visible (ite exhausted 0 consumed)))

(echo "01 Every requested batch progresses, fits the chunk and respects the cap")
(push)
(assert (or (< want 1) (> want 500) (> (+ scanned want) 2000)))
(check-sat)
(pop)

(echo "02 Every first read returns precisely one lookahead if available")
(push)
(assert (and (= scanned 0) (distinct want goal)))
(check-sat)
(pop)

(echo "03 One missing row costs exactly one read after any nonempty first sample")
(push)
(assert (and (= scanned goal) (= matched n) (distinct (+ matched want) goal)))
(check-sat)
(pop)

(echo "04 After one replacement round the special case cannot repeat")
(push)
(assert (and (= scanned goal) (> matched 0) (<= (+ scanned want) goal)))
(check-sat)
(pop)

(echo "05 The first unreturned winner cannot fall behind the cursor")
(push)
(assert (and (> winners n) (or (< cursor n) (>= cursor lookahead))))
(check-sat)
(pop)

(echo "06 Even an all-muted capped page advances through its last read")
(push)
(assert (and (= consumed 2000) (not exhausted) (= winners 0) (distinct cursor 2000)))
(check-sat)
(pop)

(echo "07 A fixed 500-row second read overfetches after one text-only exclusion")
(push)
(assert (and (= n 10) (= scanned goal) (= matched n) (> (+ scanned 500) 500) (= want 1)))
(check-sat)
(get-value (n scanned matched want (+ scanned 500)))
(pop)

(echo "08 Fixed-size reads can overshoot the cap after a small first query")
(push)
(assert (and (= n 1) (= scanned (+ goal 1500)) (> (+ scanned 500) 2000)))
(check-sat)
(get-value (n scanned want (+ scanned 500)))
(pop)

(echo "09 Using the last scanned row as cursor would drop a lookahead")
(push)
(assert (and (= n 1) (= winners 2) (= consumed 2) (>= consumed lookahead)))
(check-sat)
(get-value (n last-visible lookahead consumed cursor))
(pop)

(echo "10 An adaptive replacement never requests more than the first page")
(push)
(assert (and refill (> want goal)))
(check-sat)
(pop)

(echo "11 Replacing exactly the deficit can miss the lookahead on alternating rows")
(push)
(assert (and (= n 10) (= scanned 11) (= matched 6) refill
             (< (+ matched (div deficit 2)) goal) (= (+ matched (div want 2)) goal)))
(check-sat)
(get-value (n scanned matched deficit want))
(pop)
