; UTC instants and wall times are integer seconds. Offset is constant on each
; side of at most one transition in the two-day probe window around target.
(set-logic QF_LIA)
(declare-const t Int)
(declare-const before Int)
(declare-const after Int)
(declare-const target Int)
(declare-const instant Int)
(define-fun wall ((x Int)) Int (+ x (ite (< x t) before after)))
(define-fun a () Int (- target before))
(define-fun b () Int (- target after))
(define-fun early () Int (ite (< a b) a b))
(define-fun late () Int (ite (< a b) b a))
(assert (and (< (- 86400) before 86400) (< (- 86400) after 86400)))

; Every preimage is covered by correcting for one of the two offsets.
(push)
(assert (and (= (wall instant) target) (distinct instant a) (distinct instant b)))
(check-sat)
(pop)

; The bracketing probes always enclose the candidate instants.
(push)
(assert (or (<= early (- target 86400)) (>= late (+ target 86400))))
(check-sat)
(pop)

; Earliest and latest exact solutions choose the correct sides of a fold.
(push)
(assert (= (wall instant) target))
(assert (< instant (ite (= (wall early) target) early late)))
(check-sat)
(pop)
(push)
(assert (= (wall instant) target))
(assert (> instant (ite (= (wall late) target) late early)))
(check-sat)
(pop)

; A missing target implies a forward jump strictly after early and by late.
(push)
(assert (and (distinct (wall early) target) (distinct (wall late) target)))
(assert (not (and (< before after) (< early t) (<= t late)
                  (< (wall (- t 1)) target) (> (wall t) target))))
(check-sat)
(pop)

; One bisection step preserves the transition and strictly shrinks the bracket.
(declare-const lo Int)
(declare-const hi Int)
(define-fun mid () Int (div (+ lo hi) 2))
(define-fun next-lo () Int (ite (< mid t) mid lo))
(define-fun next-hi () Int (ite (< mid t) hi mid))
(push)
(assert (and (< lo t) (<= t hi) (< (+ lo 1) hi)))
(assert (not (and (< next-lo t) (<= t next-hi) (< (- next-hi next-lo) (- hi lo)))))
(check-sat)
(pop)

; A single offset at the UTC guess can assign a different local clock.
(push)
(assert (and (= before 36000) (= after 39600) (= t 0) (= target 32400)))
(define-fun guess () Int (- target (ite (< target t) before after)))
(assert (and (distinct (wall guess) target) (= (wall a) target)))
(check-sat)
(get-value (a guess target))
(pop)

; The last second of a valid date can occur twice.
(push)
(assert (and (< after before) (= (wall early) target) (= (wall late) target) (< early late)))
(check-sat)
(get-value (before after early late t))
(pop)

; Two non-forced deliveries may both see an old watermark before either commits.
(declare-const old-mark Bool)
(declare-const successful Bool)
(declare-const read-a Int)
(declare-const read-b Int)
(declare-const write-a Int)
(declare-const write-b Int)
(push)
(assert (and (not old-mark) successful (< read-a write-a) (< read-b write-b)))
; Each caller reads before the other success becomes visible.
(assert (and (< read-a write-b) (< read-b write-a)))
(check-sat)
(get-value (read-a read-b write-a write-b))
(pop)

; Serializing automatic sends with a local success mark excludes two successful
; sends for the same period. A failed delivery leaves that period retryable.
(push)
(define-fun send-first () Bool (not old-mark))
(define-fun next-mark () Bool (or old-mark (and send-first successful)))
(assert (and send-first successful (not next-mark)))
(check-sat)
(pop)
(push)
(assert (and (not old-mark) (not successful) (not (or old-mark (and (not old-mark) successful)))))
(check-sat)
(pop)
