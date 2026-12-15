; A normalized window is keyed by its positive duration in minutes. A reading
; carries its percent and reset together. A measured zero is distinct from Missing.
(set-logic ALL)
(declare-datatypes () ((Reading Missing (Seen (percent Int) (reset Int)))))
(declare-const primary Int)
(declare-const secondary Int)
(declare-const live (Array Int Reading))
(declare-const history (Array Int Reading))
(declare-const timestamped Bool)
(declare-const oldTime Int)
(declare-const newTime Int)
(declare-const id Int)
(define-fun active ((i Int)) Bool (and (> i 0) (or (= i primary) (= i secondary))))
(define-fun observed ((i Int)) Bool (and (active i) (distinct (select live i) Missing)))
(define-fun publish () Bool (and timestamped (or (observed primary) (observed secondary))))
(define-fun keep ((i Int)) Reading
  (ite publish (ite (active i) (ite (observed i) (select live i) (select history i)) Missing) (select history i)))
(define-fun clock () Int (ite publish newTime oldTime))
(define-fun display ((i Int)) Reading (ite (observed i) (select live i) (keep i)))

; Any current observation wins intact, even zero.
(push)(assert (observed id))(assert (distinct (display id) (select live id)))(check-sat)(pop)
; On a partial sample, a missing active window keeps its own last measured pair.
(push)(assert publish)(assert (active id))(assert (not (observed id)))
(assert (distinct (keep id) (select history id)))(check-sat)(pop)
; A retired duration cannot reappear in a newly accepted sample.
(push)(assert publish)(assert (not (active id)))(assert (distinct (keep id) Missing))(check-sat)(pop)
; A repeated failure keeps every duration and leaves the last success time alone.
(push)(assert (not publish))(assert (or (distinct (keep id) (select history id)) (distinct clock oldTime)))(check-sat)(pop)
; Swapping primary and secondary is immaterial to the observation clock.
(push)(assert (distinct publish (and timestamped (or (observed secondary) (observed primary)))))(check-sat)(pop)
; Even when display falls back to 100%, raw quota can remain unknown.
(push)(assert (active id))(assert (= (select live id) Missing))(assert (= (select history id) (Seen 100 80)))
(assert (distinct (display id) (select live id)))(check-sat)(get-value ((display id) (select live id)))(pop)
; A 5h/7d-only recorder drops a real 24h period.
(push)(assert timestamped)(assert (= id 1440))(assert (= primary id))(assert (= (select live id) (Seen 73 90)))
(assert (distinct (keep id) (ite (or (= id 300) (= id 10080)) (keep id) Missing)))
(check-sat)(get-value (id (keep id)))(pop)
; A timestamp on an otherwise empty response cannot establish a successful measurement.
(push)(assert timestamped)(assert (not (observed primary)))(assert (not (observed secondary)))
(assert (> newTime oldTime))(assert (distinct clock newTime))(check-sat)(get-value (oldTime newTime clock))(pop)
; An alias has a value only for the same positive duration.
(declare-const aliasMinutes Int)(declare-const aliasValue Reading)
(define-fun fallback () Reading (ite (and (> id 0) (= aliasMinutes id)) aliasValue Missing))
(push)(assert (distinct id aliasMinutes))(assert (distinct fallback Missing))(check-sat)(pop)
(push)(assert (= id 1440))(assert (= aliasMinutes 10080))(assert (= aliasValue (Seen 89 77)))
(assert (distinct aliasValue fallback))(check-sat)(get-value (id aliasMinutes fallback aliasValue))(pop)

; For dated views, a compact row reconstructs both the history and its clock
; from the live columns. Integer reason 0 denotes a completed refresh.
(declare-const reason Int)
(define-fun separate () Bool (or (distinct reason 0) (distinct oldTime newTime) (distinct history live)))
(define-fun restored ((i Int)) Reading (select (ite separate history live) i))
(push)(assert (or (distinct (restored id) (select history id))
                  (distinct (ite separate oldTime newTime) oldTime)
                  (distinct (ite separate reason 0) reason)))(check-sat)(pop)
; A timestamp-only compression rule overwrites a dated reading after an undated update.
(push)(assert (= reason 0))(assert (= oldTime newTime))(assert (= id 1440))
(assert (= (select live id) (Seen 74 90)))(assert (= (select history id) (Seen 73 90)))
(assert (distinct (select live id) (restored id)))(check-sat)(get-value ((select live id) (restored id)))(pop)

; Revision order abstracts the persisted, canonical ISO timestamps. The reading
; stands for the entire row, so its live and historical fields move together.
(declare-datatypes () ((Row (Entry (revision Int) (reading Reading)))))
(declare-const a Row)(declare-const b Row)(declare-const c Row)
(define-fun accept ((held Row) (incoming Row)) Row
  (ite (>= (revision incoming) (revision held)) incoming held))
; Grouping a batch before the database guard gives the same row as sequential writes.
(push)(assert (distinct (accept (accept a b) c) (accept a (accept b c))))(check-sat)(pop)
; Distinct revisions commute and equal revisions retain the last arrival.
(push)(assert (ite (= (revision a) (revision b))
  (distinct (accept a b) b) (distinct (accept a b) (accept b a))))(check-sat)(pop)
; A batch retaining only the last arrival can discard a newer snapshot.
(push)(assert (> (revision a) (revision b)))(assert (distinct (reading a) (reading b)))
(assert (distinct (accept a b) b))(check-sat)(get-value (a b (accept a b)))(pop)
