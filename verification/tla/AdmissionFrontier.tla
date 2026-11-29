---------------- MODULE AdmissionFrontier ----------------
EXTENDS Naturals

CONSTANT ReplayOnAppend

VARIABLES prefix, tail, checkpoint, authority, branch, path, evaluated, build, access, wrote
vars == <<prefix, tail, checkpoint, authority, branch, path, evaluated, build, access, wrote>>

Init ==
  /\ prefix = 0 /\ tail = 0
  /\ checkpoint = "missing" /\ authority = "unchanged" /\ branch = "linear"
  /\ path = "selecting" /\ evaluated = 0
  /\ build = 0 /\ access = "unchecked" /\ wrote = FALSE

Select ==
  /\ path = "selecting"
  /\ prefix' \in {200, 200000}
  /\ tail' \in {0, 1, 2}
  /\ checkpoint' \in {"verified", "missing", "corrupt", "changedPolicy"}
  /\ authority' \in {"unchanged", "revoked"}
  /\ branch' \in {"linear", "independent", "conflict"}
  /\ path' = "unchecked"
  /\ UNCHANGED <<evaluated, build, access, wrote>>

Trusted == checkpoint = "verified"
CanAppend == Trusted /\ branch # "conflict"

Decide ==
  /\ path = "unchecked"
  /\ path' = IF Trusted /\ tail = 0 THEN "reuse"
             ELSE IF CanAppend THEN "append" ELSE "needsRecovery"
  /\ evaluated' = IF path' = "append" THEN IF ReplayOnAppend THEN prefix + tail ELSE tail
                  ELSE 0
  /\ UNCHANGED <<prefix, tail, checkpoint, authority, branch, build, access, wrote>>

Recover ==
  /\ path = "needsRecovery"
  /\ path' = "recovered"
  /\ evaluated' = prefix + tail
  /\ checkpoint' = "verified"
  /\ UNCHANGED <<prefix, tail, authority, branch, build, access, wrote>>

Ready == path \in {"reuse", "append", "recovered"}

CheckRights ==
  /\ Ready /\ access = "unchecked"
  /\ access' = IF authority = "revoked" THEN "denied" ELSE "verified"
  /\ UNCHANGED <<prefix, tail, checkpoint, authority, branch, path, evaluated, build, wrote>>

Write ==
  /\ Ready /\ access = "verified" /\ ~wrote
  /\ wrote' = TRUE
  /\ UNCHANGED <<prefix, tail, checkpoint, authority, branch, path, evaluated, build, access>>

Revoke ==
  /\ authority = "unchanged" /\ Ready
  /\ authority' = "revoked" /\ access' = "unchecked" /\ wrote' = FALSE
  /\ path' = "unchecked" /\ evaluated' = 0
  /\ UNCHANGED <<prefix, tail, checkpoint, branch, build>>

Restart ==
  /\ Ready
  /\ path' = "unchecked" /\ evaluated' = 0
  /\ access' = "unchecked" /\ wrote' = FALSE
  /\ UNCHANGED <<prefix, tail, checkpoint, authority, branch, build>>

Deploy ==
  /\ Ready /\ build = 0 /\ build' = 1
  /\ path' = "unchecked" /\ evaluated' = 0
  /\ access' = "unchecked" /\ wrote' = FALSE
  /\ UNCHANGED <<prefix, tail, checkpoint, authority, branch>>

Next == Select \/ Decide \/ Recover \/ CheckRights \/ Write \/ Revoke \/ Restart \/ Deploy
Spec == Init /\ [][Next]_vars

TailWorkIsBounded == path = "append" => evaluated = tail
UnchangedOpenIsFree == path = "reuse" => Trusted /\ tail = 0 /\ evaluated = 0
AmbiguousHistoryDoesNotCommit == path = "needsRecovery" => evaluated = 0
WriteRequiresCurrentRights == wrote => Ready /\ access = "verified" /\ authority = "unchanged"
RecoveryCannotGrantWrites == path = "recovered" /\ access = "unchecked" => ~wrote
BuildDoesNotChangeCheckpointPolicy == path = "reuse" /\ build = 1 => checkpoint = "verified"
===========================================================
