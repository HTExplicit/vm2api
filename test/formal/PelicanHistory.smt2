; A scope is an arbitrary finite string of UTF-16 code units. Compound keys
; [owner, id] compare their first element before their second. Thus the
; inclusive lower key [s] accepts owner >= s (even if id is not a string);
; the exclusive upper key [s + NUL] accepts only owner < s + NUL.
(set-logic ALL)
(declare-datatypes () ((Word end (unit (head (_ BitVec 16)) (tail Word)))))
(define-fun-rec before ((a Word) (b Word)) Bool
  (ite (= b end) false
    (ite (= a end) true
      (or (bvult (head a) (head b))
          (and (= (head a) (head b)) (before (tail a) (tail b)))))))
(define-fun-rec upper ((s Word)) Word
  (ite (= s end) (unit #x0000 end) (unit (head s) (upper (tail s)))))
(define-fun in-range ((s Word) (owner Word)) Bool
  (and (not (before owner s)) (before owner (upper s))))
(declare-const s Word)(declare-const owner Word)
(declare-const a (_ BitVec 16))(declare-const b (_ BitVec 16))

(echo "01 the empty scope includes itself")
(push)(assert (not (in-range end end)))(check-sat)(pop)
(echo "02 the empty scope excludes every nonempty owner, including a leading NUL")
(push)(assert (in-range end (unit b owner)))(check-sat)(pop)
(echo "03 each nonempty scope excludes the empty owner")
(push)(assert (in-range (unit a s) end))(check-sat)(pop)
(echo "04 induction on the pair of tails proves the range selects exactly the equal scope")
(push)(assert (= (in-range s owner) (= s owner)))
(assert (distinct (in-range (unit a s) (unit b owner)) (= (unit a s) (unit b owner))))
(check-sat)(pop)
(echo "05 using U+FFFF as a maximum id can leave behind a legal id from the target scope")
(push)(assert (before (unit #xffff end) (unit #xffff (unit #x0000 end))))
(check-sat)(pop)

; Consider one id in a runner. Zero means absent; positive revisions identify
; distinct immutable batch snapshots, including a retry with the same batch id.
; Inputs are accepted in this page, and the later save commits successfully.
(declare-const original Int)(declare-const current Int)(declare-const ok Bool)
(assert (>= original 0))(assert (>= current 0))
(define-fun ui ((old Int) (now Int) (success Bool)) Int
  (ite (and success (= old now)) 0 now))
(define-fun queued-disk ((old Int) (now Int) (success Bool)) Int
  (let ((cleared (ite success 0 old)))
    (ite (= old now) cleared now)))
(echo "06 awaited writes, clear, then later saves agree with the in-memory revision")
(push)(assert (distinct (queued-disk original current ok) (ui original current ok)))(check-sat)(pop)
(echo "07 a clear failure preserves the latest batch")
(push)(assert (distinct (ui original current false) current))(check-sat)(pop)
(echo "08 a successful clear keeps a retried batch even though its id is unchanged")
(push)(assert (> original 0))(assert (> current original))(assert (= (ui original current true) 0))(check-sat)(pop)
(echo "09 waiting only for old writes lets a late scope clear erase a newly saved batch")
(push)(assert (= original 0))(assert (> current 0))
(assert (distinct 0 (queued-disk original current true)))
(check-sat)(get-value (original current))(pop)
