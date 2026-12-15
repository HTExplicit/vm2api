; P distinct exact pairs and A nonempty accounts. Each nonempty account
; has one first pair. Every further distinct pair and every empty account
; pair contributes one extra to P. The effective rule is the first of
; exact pair, account, VM, then the rolling default. Rank -1 means absent.
(set-logic QF_LIA)
(declare-const accounts Int)
(declare-const extra Int)
(declare-const empty Int)
(declare-const exact Int)
(declare-const account Int)
(declare-const vm Int)
(assert (and (>= accounts 0) (>= extra 0) (>= empty 0)))
(define-fun pairs () Int (+ accounts extra empty))
(assert (and (>= exact -1) (>= account -1) (>= vm -1)))
(assert (=> (>= account 0) (> accounts 0)))
(assert (=> (and (>= exact 0) (< account 0)) (> empty 0)))
(assert (=> (and (>= exact 0) (>= account 0)) (<= account exact)))
; A different first occurrence for this same nonempty account implies
; another distinct VM for that account.
(assert (=> (and (>= account 0) (> exact account)) (> extra 0)))
(define-fun fallback () Int (ite (>= account 0) account vm))
(define-fun full () Int (ite (>= exact 0) exact fallback))
(define-fun simplified () Int (ite (> pairs accounts) full fallback))

(echo "01 There cannot be fewer distinct pairs than nonempty accounts")
(push)
(assert (< pairs accounts))
(check-sat)
(pop)

(echo "02 An empty account pair forces the exact mapping to remain")
(push)
(assert (and (> empty 0) (= pairs accounts)))
(check-sat)
(pop)

(echo "03 When counts agree a present exact rule is the first account rule")
(push)
(assert (and (= pairs accounts) (>= exact 0) (distinct exact account)))
(check-sat)
(pop)

(echo "04 Omitting the redundant join preserves the identity of the selected rule")
(push)
(assert (distinct simplified full))
(check-sat)
(pop)

(echo "05 Without an exact match the first account still beats an earlier VM")
(push)
(assert (and (< exact 0) (>= vm 0) (> account vm) (distinct simplified account)))
(check-sat)
(pop)

(echo "06 When neither pair nor account matches the VM or default is unchanged")
(push)
(assert (and (< exact 0) (< account 0) (distinct simplified vm)))
(check-sat)
(pop)

(echo "07 An unconditional omission can choose a different reset on a second VM")
(push)
(assert (and (= accounts 1) (= extra 1) (= empty 0) (= account 0) (= exact 1) (distinct full fallback)))
(check-sat)
(get-value (accounts pairs account exact full fallback))
(pop)

(echo "08 An empty account with a matching pair can take priority over a VM fallback")
(push)
(assert (and (= accounts 0) (= empty 1) (= extra 0) (= exact 1) (= vm 0) (distinct full fallback)))
(check-sat)
(get-value (accounts pairs account exact vm full fallback))
(pop)
