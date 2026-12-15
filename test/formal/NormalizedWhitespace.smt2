; A maximal whitespace run has two character classes: ASCII space (" ") and any
; other ECMAScript whitespace ("t"). All other UTF-16 units pass through the
; whitespace regexes unchanged. The companion property checks the runtime
; partition, default lowercase mappings, and the actual JavaScript entry point.
(set-logic QF_SLIA)
(define-fun ws () (RegLan String) (re.union (str.to_re " ") (str.to_re "t")))
(define-fun original () (RegLan String) (re.+ ws))
(define-fun rewritten () (RegLan String)
  (re.union (re.++ (str.to_re " ") (re.+ ws))
            (re.++ (str.to_re "t") (re.* ws))))
(declare-const run String)

; The new expression matches exactly the old runs except for one ASCII space.
(push)
(assert (distinct original (re.union (str.to_re " ") rewritten)))
(check-sat)
(pop)
(push)
(assert (str.in_re " " rewritten))
(check-sat)
(pop)

; Skipping all singleton runs would preserve a tab in the middle of a word pair.
(push)
(assert (and (str.in_re run original) (= (str.len run) 1) (distinct run " ")))
(check-sat)
(pop)

; before and after describe the two implementations on one maximal run. Prefix
; and suffix are represented by the facts that matter to trimming and escaping.
(declare-const prefix String)
(declare-const atEnd Bool)
(define-fun atStart () Bool (= prefix ""))
(define-fun slash () Bool (str.suffixof (str.from_code 92) prefix))
(define-fun escaped () String (ite slash "" " "))
(define-fun before () String (ite (or atStart atEnd) "" escaped))
; Inside the string the two language checks above give this exact predicate
; for every maximal run. At either edge trim removes the whole run first.
(define-fun canonical () String (ite (distinct run " ") " " run))
(define-fun after () String (ite (or atStart atEnd) "" (ite (and slash (= canonical " ")) "" canonical)))

; An arbitrary common output prefix remains equal after consuming a run
; and the next unchanged span. The empty prefix and empty terminal span cover
; both boundaries. Applying this step inductively covers any number of runs.
(declare-const nextSpan String)
(push)
(assert (= atEnd (= nextSpan "")))
(assert (distinct (str.++ prefix before nextSpan) (str.++ prefix after nextSpan)))
(check-sat)
(pop)

; For default Unicode Final_Sigma, scanning past case-ignorables at a string
; edge starts with no cased letter. An uncased padding character preserves
; that state, so any length of trimmed padding makes the same contribution.
(declare-const ignorable Bool)
(define-fun scan ((skip Bool) (cased Bool) (far Bool)) Bool (ite skip far cased))
(assert (distinct (scan ignorable false false) false))
(check-sat)
