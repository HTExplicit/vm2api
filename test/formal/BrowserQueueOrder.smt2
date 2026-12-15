; Ranks in the pending queue are unique. The active job has already been
; removed. An interactive request moves a pending job to rank zero.
(set-logic QF_NIA)
(declare-const n Int)
(declare-const i Int)
(declare-const j Int)
(declare-const target Int)
(assert (and (<= 0 i) (< i j) (< j n)))
(assert (and (<= 0 target) (< target n)))
(define-fun rank ((x Int)) Int (ite (= x target) 0 (ite (< x target) (+ x 1) x)))
(push)(assert (distinct (rank target) 0))(check-sat)(pop)
(push)(assert (or (< (rank i) 0) (>= (rank i) n) (< (rank j) 0) (>= (rank j) n)))(check-sat)(pop)
(push)(assert (= (rank i) (rank j)))(check-sat)(pop)
(push)(assert (distinct i target))(assert (distinct j target))(assert (>= (rank i) (rank j)))(check-sat)(pop)
(push)(assert (= target 0))(assert (or (distinct (rank i) i) (distinct (rank j) j)))(check-sat)(pop)
; Removing a queued job cannot invert any pair of remaining jobs.
(define-fun remaining ((x Int)) Int (ite (> x target) (- x 1) x))
(push)(assert (distinct i target))(assert (distinct j target))
(assert (or (>= (remaining i) (remaining j)) (< (remaining i) 0) (>= (remaining j) (- n 1))))(check-sat)(pop)
; Skipping the scan for a running job is sound only under disjointness.
; -1 is the sentinel for a job absent from the queue.
(declare-const activeRank Int)
(define-fun legacy ((x Int)) Int (ite (< activeRank 0) x (ite (= x activeRank) 0 (ite (< x activeRank) (+ 1 x) x))))
(push)(assert (= activeRank (- 1)))(assert (distinct (legacy i) i))(check-sat)(pop)
(push)(assert (= activeRank j))(assert (distinct (legacy i) i))
(check-sat)(get-value (activeRank i (legacy i)))(pop)
; One grant per queued job, no concurrent additions. Previously shutdown
; iterated over every remaining grant at each removal.
(define-fun visits ((count Int)) Int (div (* count (+ count 1)) 2))
(push)(assert (distinct (visits n) (+ n (visits (- n 1)))))(check-sat)(pop)
(push)(assert (= n 2))(assert (> (visits n) n))(check-sat)(get-value (n (visits n) (visits 0)))(pop)
(push)(assert (distinct (visits 0) 0))(check-sat)(pop)
