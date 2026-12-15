; A record observed at a synchronous boundary. Binding abstracts the normalized
; proxy id, local flag, endpoint and egress mode. Other metadata is not intent.
(set-logic ALL)
(declare-datatypes () ((Slot (slot (running Bool) (localDocker Bool) (id Int)
                                  (enabled Bool) (off Bool) (binding Int) (rev Int)))
                       (Decision proceed skip conflict)))
(declare-const start Slot)
(declare-const seen Slot)
(declare-const patchInput Slot)
(declare-const reply Slot)
(assert (and (running start) (localDocker start)))
(assert (and (>= (rev seen) 0) (>= (rev patchInput) 0)))
(define-fun matches ((s Slot)) Bool
  (and (localDocker s) (= (id start) (id s)) (= (enabled start) (enabled s))
       (= (off start) (off s)) (= (binding start) (binding s))))
(define-fun check ((s Slot)) Decision
  (ite (not (running s)) skip (ite (matches s) proceed conflict)))
(define-fun guard ((prior Decision) (s Slot)) Decision
  (ite (= prior proceed) (check s) prior))
(define-fun beforeWrite () Decision (guard (check seen) patchInput))
(define-fun atReply () Decision (guard beforeWrite reply))
(define-fun afterWrite () Int (ite (= beforeWrite proceed) (+ (rev patchInput) 1) (rev patchInput)))
; Any terminal decision survives an arbitrary subsequent observation (inductive step).
(declare-const d Decision)
(push)(assert (distinct d proceed))(assert (distinct (guard d reply) d))(check-sat)(pop)
; Every write uses the actual patch input. A stop or rebind preserves its revision.
(push)(assert (or (not (running patchInput)) (not (matches patchInput))))
(assert (distinct afterWrite (rev patchInput)))(check-sat)(pop)
; Older check-then-read allowed a stopped newer record to be overwritten.
(push)(assert (= (check seen) proceed))(assert (not (running patchInput)))
(assert (> (rev patchInput) (rev seen)))(assert (distinct (+ (rev patchInput) 1) afterWrite))
(check-sat)(get-value ((running seen) (running patchInput) (rev seen) afterWrite)) (pop)
; Neither a late success nor a late fallback can reopen a cancelled registration.
(push)(assert (= atReply proceed))
(assert (or (not (running seen)) (not (running patchInput)) (not (running reply))
            (not (matches seen)) (not (matches patchInput)) (not (matches reply))))
(check-sat)(pop)
; An operator-off slot already running is still eligible. Revision alone may change.
(push)(assert (off start))(assert (= seen start))(assert (= reply start))
(assert (= patchInput (slot true true (id start) (enabled start) true (binding start) (+ 1 (rev start)))))
(assert (distinct atReply proceed))(check-sat)(pop)
; The converse requires an explicit epoch or coordination between writers.
; A stop and restart both between observations are invisible to this protocol.
(declare-const hidden Slot)
(push)(assert (not (running hidden)))(assert (= seen start))(assert (= patchInput start))
(assert (= reply start))(assert (= atReply proceed))
(check-sat)(get-value ((running hidden) atReply))(pop)
; Verification and registration must agree on eligibility for each reference.
(declare-datatypes () ((Status live stopped dead disabled error unknown)))
(declare-const status Status)
(declare-const validId Bool)
(declare-const retained Bool)
(define-fun eligible () Bool
  (and validId (not (or (= status stopped) (= status disabled) (= status error) (= status dead)))))
(define-fun registered () Bool (and eligible retained))
(define-fun missing () Bool (and eligible (not registered)))
(push)(assert retained)(assert missing)(check-sat)(pop)
(push)(assert eligible)(assert (not retained))(assert (not missing))(check-sat)(pop)
; Checking all input refs after filtering the submitted set cannot converge.
(push)(assert validId)(assert retained)(assert (= status stopped))(assert (not registered))(assert (not missing))
(check-sat)(get-value (status validId registered missing))(pop)
; A stable generation is reused only when the exact published input was compared.
(declare-const prev Int)(declare-const kernel Int)(declare-const unchanged Bool)
(assert (and (>= prev 0) (>= kernel 0)))
(define-fun base () Int (ite (> prev kernel) prev kernel))
(define-fun next () Int (ite (and unchanged (> base 0)) base (+ base 1)))
(push)(assert (or (< next 1) (< next prev) (< next kernel)
                  (and (not unchanged) (or (<= next prev) (<= next kernel)))))(check-sat)(pop)
; A second identity read could previously change the published content without a bump.
(declare-const cached Int)(declare-const compared Int)(declare-const reread Int)
(push)(assert (= unchanged (= cached compared)))(assert (> prev 0))(assert (= prev next))
(assert (distinct cached reread))(check-sat)(get-value (prev next cached compared reread))(pop)
