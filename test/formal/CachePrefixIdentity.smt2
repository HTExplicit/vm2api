; Hash equality is the implementation's comparison, not a claim that truncated
; SHA-256 is injective. retained includes image data and literal captions;
; identity is computed after image removal. Cache-control markers are absent.
(set-logic ALL)
(declare-const prevHash Int)
(declare-const nextHash Int)
(declare-const prevId Int)
(declare-const nextId Int)
(declare-const sameRole Bool)
(declare-const oldCount Int)
(declare-const newCount Int)
(define-fun shape () Bool (and sameRole (= oldCount newCount)))
(define-fun oldReuse () Bool (and shape (= prevId nextId)))
(define-fun reuse () Bool (and shape (= prevHash nextHash)))
(assert (and (>= oldCount 0) (>= newCount 0)))

; Both image replacement and removal of a literal omission label can have
; identical stripped identities despite a changed retained payload.
(push)
(assert (and oldReuse (> oldCount 0) (distinct prevHash nextHash)))
(check-sat)
(pop)
(push)
(assert (and oldReuse (= oldCount 0) (distinct prevHash nextHash)))
(check-sat)
(pop)
(push)
(assert (and reuse (distinct prevHash nextHash)))
(check-sat)
(pop)

; Skipping a shared message within one diagnostic is valid for any deterministic
; content hash. Session comparisons instead use a stored digest from the prior turn.
(declare-sort Message 0)
(declare-fun contentHash (Message) Int)
(declare-const left Message)
(declare-const right Message)
(push)
(assert (and (= left right) (distinct (contentHash left) (contentHash right))))
(check-sat)
(pop)

; At offset i, hit = -1 means the already-scanned prefix is equal; otherwise
; it is the FIRST difference. Inspecting the next common position updates
; this invariant. Running out of current entries is a difference at i, while
; running out of previous entries is an append-only extension.
(declare-const previous (Array Int Int))
(declare-const current (Array Int Int))
(declare-const i Int)
(declare-const hit Int)
(declare-const witness Int)
(define-fun equalAt ((j Int)) Bool (= (select previous j) (select current j)))
(define-fun valid ((end Int) (first Int)) Bool
  (and (>= end 0)
       (or (= first (- 1)) (and (<= 0 first) (< first end) (not (equalAt first))))
       (forall ((j Int))
         (=> (and (<= 0 j) (< j (ite (= first (- 1)) end first))) (equalAt j)))))
(define-fun step () Int (ite (and (= hit (- 1)) (not (equalAt i))) i hit))
(push)
(assert (not (valid 0 (- 1))))
(check-sat)
(pop)
(push)
(assert (and (valid i hit) (not (valid (+ i 1) step))))
(check-sat)
(pop)
(declare-const oldLen Int)
(declare-const newLen Int)
(assert (and (>= oldLen 0) (>= newLen 0)))
(define-fun common () Int (ite (< oldLen newLen) oldLen newLen))
(define-fun finish () Int (ite (and (= hit (- 1)) (> oldLen newLen)) common hit))
(push)
(assert (valid common hit))
(assert (= finish (- 1)))
(assert (or (> oldLen newLen) (and (<= 0 witness) (< witness oldLen) (not (equalAt witness)))))
(check-sat)
(pop)

; No serialization can contain a matched literal counter when the ASCII
; opening tag is absent. A hit on a property name alone remains possible.
(declare-const encoded String)
(declare-const a String)
(declare-const b String)
(push)
(assert (= encoded (str.++ a "<total_tokens>" b)))
(assert (not (str.contains encoded "<total_tokens>")))
(check-sat)
(pop)
; Delimited joins are not injective for arrays of JSON keys. Even a permutation
; of two distinct keys can collide when the separator occurs in a key.
(declare-const x String)
(declare-const y String)
(define-fun nul () String (str.from_code 0))
(push)
(assert (and (= x "") (= y nul) (distinct x y)
             (= (str.++ x nul y) (str.++ y nul x))))
(check-sat)
(pop)
