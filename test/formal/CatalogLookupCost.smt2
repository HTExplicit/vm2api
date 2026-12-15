
; Count reads of stored row ids when a single model list is probed many times.
; A dense list with at least sixteen entries is indexed once per synchronous
; call. Lookup itself consults the Map and performs no additional row.id read.
; The older search visits all rows only on a miss. These are operation counts,
; not wall-time bounds. No property of the JS engine or hash collision rates.
(set-logic QF_NIA)
(declare-const size Int)
(declare-const lookups Int)
(declare-const oldReads Int)
(assert (>= lookups 0))
(declare-const built Bool)
(declare-const reads Int)
(declare-const first Int)
(assert (and (>= size 16) (>= first 1) (<= first size)))
(define-fun transition ((previous Int) (indexed Bool)) Int
  (+ previous (ite indexed 0 size)))

(echo "01 Base: initial index construction needs exactly one id read per element")
(push)
(assert (distinct (transition 0 false) size))
(check-sat)
(pop)

(echo "02 Step: every subsequent lookup leaves the read count unchanged")
(push)
(assert (and built (distinct (transition reads built) reads)))
(check-sat)
(pop)

(echo "03 Induction: the first lookup and subsequent hits share the same upper bound")
(push)
(assert (and (= reads (ite built size 0)) (> (transition reads built) size)))
(check-sat)
(pop)

(echo "04 Each old miss adds exactly one list scan to the inductive total")
(push)
(assert (and (= oldReads (* lookups size)) (distinct (+ oldReads size) (* (+ lookups 1) size))))
(check-sat)
(pop)

(echo "05 At least one hundred misses imply at least one hundred times as many old row reads")
(push)
(assert (and (>= lookups 100) (= oldReads (* lookups size)) (= reads (transition 0 false)) (< oldReads (* 100 reads))))
(check-sat)
(pop)

(echo "06 Indexing an isolated early hit can require more reads than a linear probe")
(push)
(assert (and (= size 16) (= first 1) (> (transition 0 false) first)))
(check-sat)
(get-value (size first (transition 0 false)))
(pop)

(echo "07 Building a fresh index for every query repeats the scan")
(push)
(assert (and (= size 64) (> (transition (transition 0 false) false) (transition (transition 0 false) true))))
(check-sat)
(get-value (size (transition (transition 0 false) false) (transition (transition 0 false) true)))
(pop)
