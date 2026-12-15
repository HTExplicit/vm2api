; One request, after parsing and normalizing finite numeric settings.
; A non-positive configured cap denotes absence, fraction or invalid input.
; One distinct account is tried initially. Only a switch to an untried
; account consumes another distinct entry. Same-account retries, total
; attempt limits and deadlines can stop earlier and never add capacity.
(set-logic QF_LIA)
(declare-const configured Int)
(declare-const switches Int)
(declare-const tried Int)
(declare-const usedSwitches Int)
(declare-const stopped Bool)
(assert (>= switches 0))
(define-fun minimum ((a Int)(b Int)) Int (ite (< a b) a b))
(define-fun cap () Int (minimum 16 (ite (> configured 0) configured (+ 1 switches))))
(define-fun limit () Int (minimum switches (- cap 1)))
(define-fun invariant ((accounts Int) (spent Int)) Bool
  (and (>= accounts 1) (<= accounts cap) (>= spent 0) (<= spent limit) (<= accounts (+ 1 spent))))
(assert (invariant tried usedSwitches))
(define-fun take () Bool (and (not stopped) (< tried cap) (< usedSwitches limit)))
(define-fun nextCount () Int (ite take (+ 1 tried) tried))
(define-fun nextSpent () Int (ite take (+ 1 usedSwitches) usedSwitches))

(echo "01 A normalized budget permits the first account")
(push)
(assert (not (invariant 1 0)))
(check-sat)
(pop)

(echo "02 Each distinct switch preserves both hard limits")
(push)
(assert (not (invariant nextCount nextSpent)))
(check-sat)
(pop)

(echo "03 Even an oversized configured cap never admits a seventeenth account")
(push)
(assert (> nextCount 16))
(check-sat)
(pop)

(echo "04 No speculative lease after either budget is reached")
(push)
(assert (and take (or stopped (>= tried cap) (>= usedSwitches switches))))
(check-sat)
(pop)

(echo "05 Three switches without an explicit cap permit at most four accounts")
(push)
(assert (and (= switches 3) (<= configured 0) (> nextCount 4)))
(check-sat)
(pop)

(echo "06 A fourth account refutes the former hardcoded total of three")
(push)
(assert (and (= switches 3) (= configured 0) (= tried 3) (= nextCount 4)))
(check-sat)
(get-value (cap tried nextCount usedSwitches nextSpent))
(pop)

(echo "07 A three-account setting still stops at the third account")
(push)
(assert (and (= configured 3) (= switches 7) (= tried 3) (not stopped) (not take)))
(check-sat)
(get-value (cap tried switches nextCount))
(pop)

(echo "08 Switches can be exhausted before the explicit account limit")
(push)
(assert (and (= configured 16) (= switches 1) (= tried 2) (not stopped) (not take)))
(check-sat)
(get-value (cap limit tried usedSwitches))
(pop)
