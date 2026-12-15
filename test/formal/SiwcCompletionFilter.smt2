; 57282c0f6, ecd62a364. Integer HTTP status or SQL NULL. Channels are
; 0=other or NULL, 1=SIWC, 2=prewarm. States are 0=missing/empty,
; 1=verified, 2=prewarm, 3=cancelled, 4=any other nonempty value.
; SQL truth values are -1=false, 0=unknown, 1=true, after COALESCE
; on the nullable channel, state and error string. HTTP comparisons
; still admit UNKNOWN. The extra HTTP and ERROR classifiers used by
; callers are left independent for legacy rows and other providers.
(set-logic QF_LIA)
(declare-const withinWindow Bool)
(declare-const sameSlot Bool)
(declare-const via Int)
(declare-const state Int)
(declare-const present Bool)
(declare-const status Int)
(declare-const err Bool)
(declare-const classified Bool)
(declare-const exemptCode Bool)
(assert (and (<= 0 via) (<= via 2) (<= 0 state) (<= state 4)))
(assert (and (<= 100 status) (<= status 599)))
(assert (=> exemptCode err))
(define-fun tri ((b Bool)) Int (ite b 1 (- 1)))
(define-fun both ((a Int) (b Int)) Int (ite (< a b) a b))
(define-fun either ((a Int) (b Int)) Int (ite (> a b) a b))
(define-fun http2 () Int (ite present (tri (and (>= status 200) (<= status 299))) 0))
(define-fun sqlEligible () Int
  (both (tri (and (not (= state 2)) (not (= via 2))))
        (either (tri (or (not (= via 1)) (= state 0)))
                (both (tri (and (= state 1) (not err))) http2))))
(define-fun jsEligible () Bool
  (ite (or (= state 2) (= via 2)) false
       (ite (or (not (= via 1)) (= state 0)) true
            (and (= state 1) present (>= status 200) (< status 300) (not err)))))
(define-fun previousHTTP () Bool (and present (< status 400) (not (= state 2)) (not classified)))
(define-fun business () Bool (and previousHTTP (= sqlEligible 1)))
(define-fun sla () Bool (or previousHTTP (and present (= status 429)) exemptCode))
(define-fun oldExempt () Int (either (ite present (tri (= status 429)) 0) (tri exemptCode)))
(define-fun oldError () Bool (= (both (tri classified) (- oldExempt)) 1))
(define-fun slaError () Bool (and classified (not (or (and present (= status 429)) exemptCode))))
(define-fun warmup () Bool (and business withinWindow sameSlot))

(echo "01 SQL WHERE and the JavaScript completion check agree")
(push)
(assert (xor (= sqlEligible 1) jsEligible))
(check-sat)
(pop)

(echo "02 Channel or terminal prewarming cannot graduate a slot")
(push)
(assert (and warmup (or (= via 2) (= state 2))))
(check-sat)
(pop)

(echo "03 An earlier or different slot record never contributes")
(push)
(assert (and warmup (or (not sameSlot) (not withinWindow))))
(check-sat)
(pop)

(echo "04 Known SIWC states require verification and clear 2xx delivery")
(push)
(assert (and business (= via 1) (> state 0) (or err (not (= state 1)) (not (= http2 1)))))
(check-sat)
(pop)

(echo "05 An absent terminal and ordinary channels retain their earlier success rule")
(push)
(assert (and (not (= state 2)) (or (= via 0) (and (= via 1) (= state 0))) (xor business previousHTTP)))
(check-sat)
(pop)

(echo "06 HTTP 429 and explicit exemptions cannot be SLA errors")
(push)
(assert (and slaError (or exemptCode (and present (= status 429)))))
(check-sat)
(pop)

(echo "07 A classified transport failure with no HTTP headers still counts")
(push)
(assert (and (not present) classified (not exemptCode) (not slaError)))
(check-sat)
(pop)

(echo "08 For a present status the old and new error tests agree")
(push)
(assert (and present (xor oldError slaError)))
(check-sat)
(pop)

(echo "09 A successful SIWC generation can actually count in its window")
(push)
(assert (and warmup (= via 1) (= state 1)))
(check-sat)
(get-value (via state status err))
(pop)

(echo "10 A cancelled SIWC turn refutes equality of business success and SLA")
(push)
(assert (and (= via 1) (= state 3) (= status 200) present (not err) (not classified) sla (not business)))
(check-sat)
(get-value (via state status sla business))
(pop)

(echo "11 The former NULL comparison could drop a transport error")
(push)
(assert (and (not present) classified err (not oldError) slaError))
(check-sat)
(get-value (present classified err oldExempt oldError slaError))
(pop)

(echo "12 The SQL predicate is not a two-valued expression when headers are missing")
(push)
(assert (and (= sqlEligible 0) (not jsEligible)))
(check-sat)
(get-value (via state present err sqlEligible jsEligible))
(pop)
