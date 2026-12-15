; Closed loop of 100 successes. Each client waits for its own request.
; work is total non-overlappable delay within each client's requests.
; Other clients may overlap completely. The 200 ms delay is a model
; assumption from the ten sequential simulated frames, not a timer guarantee.
; The original diagnostic used fixed comparison points of 9 and 70 rps.
; They need not hold on another run. AdmissionThroughputRatio.smt2
; covers arbitrary positive measured rates. No live service is assumed.
(set-logic QF_LRA)
(declare-const wall Real)
(declare-const work Real)
(declare-const delay Real)
(declare-const local Real)
(declare-const small Bool)
(assert (and (> wall 0) (>= delay 0) (>= local 0)))
(assert (>= work (* 100 delay)))
(assert (<= work (ite small (* 2 wall) (* 50 wall))))
(define-fun nominal () Bool (>= delay 200))
(define-fun hundred () Bool
  (ite small (<= (* 900 wall) 100000) (<= (* 7000 wall) 100000)))

(echo "01 Two clients with the nominal service floor cannot exceed 10 rps")
(push)
(assert (and small nominal (< wall 10000)))
(check-sat)
(pop)

(echo "02 Fifty clients with the nominal service floor cannot exceed 250 rps")
(push)
(assert (and (not small) nominal (< wall 400)))
(check-sat)
(pop)

(echo "03 Zero local cost cannot make either measured release throughput one hundred times larger")
(push)
(assert (and nominal (= local 0) hundred))
(check-sat)
(pop)

(echo "04 Even an eight millisecond effective floor rules out the target for these release bounds")
(push)
(assert (and (>= delay 8) hundred))
(check-sat)
(pop)

(echo "05 The two client bound is tight for perfectly balanced work")
(push)
(assert (and small (= delay 200) (= wall 10000)))
(check-sat)
(get-value (wall work delay))
(pop)

(echo "06 The fifty client bound is tight for perfectly balanced work")
(push)
(assert (and (not small) (= delay 200) (= wall 400)))
(check-sat)
(get-value (wall work delay))
(pop)

(echo "07 A hundredfold local saving need not halve elapsed request time")
(push)
(assert (and nominal (= delay 200) (= local 10) (< (+ delay local) (* 2 (+ delay (/ local 100))))))
(check-sat)
(get-value (delay local (+ delay local) (+ delay (/ local 100))))
(pop)

(echo "08 Removing the service delay changes the throughput bound")
(push)
(assert (and (= delay 0) hundred))
(check-sat)
(get-value (small wall work delay))
(pop)
