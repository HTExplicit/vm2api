; Managed writes to one slot. Fresh revisions are modeled as a strictly
; increasing logical sequence. Implementation uses opaque non-reused UUIDs,
; not a clock. Only equality of the revision is observed.
(set-logic ALL)
(declare-datatypes () ((Intent absent stopped (live (binding Int) (schedule Bool) (incarnation Int)))
                       (State (state (intent Intent) (revision Int) (data Int)))))
(define-fun advance ((s State) (i Intent) (details Int) (boot Bool)) State
  (state i (+ (revision s) (ite (or boot (distinct (intent s) i)) 1 0)) details))
(define-fun valid ((start State) (s State)) Bool
  (and ((_ is live) (intent start)) (= (intent start) (intent s)) (= (revision start) (revision s))))
(declare-const initial State)(declare-const now State)
(declare-const next Intent)(declare-const metadata Int)(declare-const reboot Bool)
(assert ((_ is live) (intent initial)))
(assert (>= (revision initial) 0))
(assert (>= (revision now) (revision initial)))
(define-fun updated () State (advance now next metadata reboot))
; A changed intent or an actual reboot invalidates all earlier observers.
(push)(assert (or reboot (distinct (intent now) next)))(assert (valid initial updated))(check-sat)(pop)
; Inductive step. Once superseded, an old observer stays invalid across any
; number of sequenced writes, including a restoration of the original intent.
(push)(assert (> (revision now) (revision initial)))(assert (valid initial updated))(check-sat)(pop)
; Metadata-only progress is transparent to a current observer.
(push)(assert (valid initial now))(assert (= next (intent now)))(assert (not reboot))
(assert (not (valid initial updated)))(check-sat)(pop)
(define-fun halt () State (advance initial stopped metadata false))
(define-fun restart () State (advance halt (intent initial) metadata false))
(push)(assert (valid initial restart))(check-sat)(pop)
; Comparing values alone misses an intervening stop/start even at identical time.
(push)(assert (= (intent restart) (intent initial)))(assert (not (valid initial restart)))
(check-sat)(get-value ((revision initial) (revision halt) (revision restart)))(pop)
; A writer that bypasses revision stamping can restore the same bytes.
(push)(assert (= now (state (intent initial) (revision initial) metadata)))
(assert (valid initial now))(assert (distinct metadata (data initial)))
(check-sat)(get-value ((intent now) (revision now) metadata (data initial)))(pop)
; Publication requires matching all staged input bytes, including metadata.
; The bytes are abstract values with exact equality, not hashes.
(declare-const readBytes Int)(declare-const finalCheckBytes Int)(declare-const atRenameBytes Int)
(declare-const busy Bool)(declare-const halted Bool)(declare-const exists Bool)
(define-fun publish () Bool (and exists (not busy) (valid initial now) (= readBytes finalCheckBytes)))
(push)(assert publish)(assert (or busy (not exists) (distinct readBytes finalCheckBytes)))(check-sat)(pop)
; A compare before rename cannot exclude another process writing after the comparison.
(push)(assert publish)(assert (distinct atRenameBytes readBytes))
(check-sat)(get-value (readBytes finalCheckBytes atRenameBytes)) (pop)
; Stop commits only when the record still exists and shutdown succeeded.
(define-fun saveStop () Bool (and exists halted))
(push)(assert (not exists))(assert saveStop)(check-sat)(pop)
; A predecessor finishing cannot release a queued successor's power guard.
(declare-sort Owner 0)
(declare-const first Owner)(declare-const last Owner)
(define-fun release ((owner Owner) (tail Owner)) Bool (= owner tail))
(push)(assert (distinct first last))(assert (release first last))(check-sat)(pop)
(push)(assert (not (release last last)))(check-sat)(pop)
; Old unconditional removal destroys a queued successor.
(push)(assert (distinct first last))(assert (not (release first last)))
(check-sat)(get-value ((= first last) (release first last)))(pop)

; A restore-local successful check caches exact decoded text. Decoding the
; same contents is deterministic and independent of pending power operations.
(declare-sort Bytes 0)
(declare-fun decodeIntent (Bytes) Intent)
(declare-fun decodeRevision (Bytes) Int)
(declare-const checked Bytes)(declare-const fresh Bytes)
(declare-const missing Bool)
(define-fun matches ((b Bytes)) Bool
  (and (= (decodeIntent b) (intent initial)) (= (decodeRevision b) (revision initial))))
(assert (matches checked))
(define-fun guarded () Bool
  (and (not missing) (not busy) (or (= fresh checked) (matches fresh))))
(push)(assert (distinct guarded (and (not missing) (not busy) (matches fresh))))(check-sat)(pop)
(push)(assert (= fresh checked))(assert (or missing busy))(assert guarded)(check-sat)(pop)
; Same file metadata is insufficient for this shortcut.
(declare-fun signature (Bytes) Int)
(push)(assert (= (signature checked) (signature fresh)))
(assert (not (matches fresh)))(check-sat)(get-value ((decodeRevision checked) (decodeRevision fresh)))(pop)
