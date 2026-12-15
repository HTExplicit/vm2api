; In each entity category, an unscoped ID stands alone and a known owner
; precedes a colon. Validation excludes colons from both ID alphabets.
; The empty owner represents a missing scope, never a selected organization.
(set-logic QF_SLIA)
(declare-const a String)
(declare-const b String)
(declare-const x String)
(declare-const y String)
(assert (and (not (str.contains a ":")) (not (str.contains b ":"))
             (not (str.contains x ":")) (not (str.contains y ":"))))
(define-fun key ((owner String) (id String)) String
  (ite (= owner "") id (str.++ owner ":" id)))
(define-fun ka () String (key a x))
(define-fun kb () String (key b y))
; For two distinct, nonempty owners, remove their longest common prefix.
; A strict prefix leaves ':' on one side and an ID character on the other.
; Otherwise there are two different ID characters. Both cases are symmetric.
(declare-const prefix String)
(declare-const u String)
(declare-const v String)
(assert (and (= (str.len u) 1) (= (str.len v) 1) (distinct u ":") (distinct v ":")))

(echo "01 An ownerless ID cannot shadow a scoped ID")
(push)
(assert (and (= a "") (distinct b "") (= ka kb)))
(check-sat)
(pop)

(echo "02 Two scoped keys with the same project ID cannot alias across owners")
(push)
(assert (and (distinct a "") (distinct b "") (distinct a b) (= x y) (= ka kb)))
(check-sat)
(pop)

(echo "03 The same owner cannot hide two different IDs")
(push)
(assert (and (= a b) (distinct x y) (= ka kb)))
(check-sat)
(pop)

(echo "04 A proper owner prefix ends at a colon and cannot match another owner character")
(push)
(assert (= (str.++ prefix ":" x) (str.++ prefix u y)))
(check-sat)
(pop)

(echo "05 A first differing owner character distinguishes the keys regardless of the tails")
(push)
(assert (and (distinct u v) (= (str.++ prefix u x) (str.++ prefix v y))))
(check-sat)
(pop)

(echo "06 Dropping the owner field can discard a second project")
(push)
(assert (and (= a "org-a") (= b "org-b") (= x "proj-p") (= y x) (distinct ka kb)))
(check-sat)
(get-value (a b x y ka kb))
(pop)
