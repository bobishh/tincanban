---------------- MODULE SavedAdmission ----------------
EXTENDS Naturals, TLC
CONSTANTS IgnoreAuthority, IgnoreRace, TrustRemoteMarker, PublishMarker, DropRetry
Fields == {"raw", "proofs", "authority", "heads", "decisions", "policy", "revision"}
InitialContext == [f \in Fields |-> 0]
TailContext == [InitialContext EXCEPT !["heads"] = 1, !["revision"] = 1]
VARIABLES context, marker, localMarker, stage, checked, reused, trustedReuse, sharedEvents, build, verifiedTail
vars == <<context, marker, localMarker, stage, checked, reused, trustedReuse, sharedEvents, build, verifiedTail>>
Init == /\ context = InitialContext /\ marker = InitialContext /\ localMarker = TRUE
        /\ stage = "idle" /\ checked = InitialContext /\ reused = FALSE
        /\ trustedReuse = FALSE /\ sharedEvents = 0
        /\ build = 0 /\ verifiedTail = FALSE
Modify(f) ==
  /\ stage \in {"idle", "checking", "checked"} /\ context[f] = 0
  /\ context' = [context EXCEPT ![f] = 1]
  /\ verifiedTail' = FALSE
  /\ UNCHANGED <<marker, localMarker, stage, checked, reused, trustedReuse, sharedEvents, build>>
RemoteClaim ==
  /\ stage = "idle" /\ context["raw"] = 0
  /\ context' = [context EXCEPT !["raw"] = 1]
  /\ marker' = context' /\ localMarker' = FALSE
  /\ verifiedTail' = FALSE
  /\ UNCHANGED <<stage, checked, reused, trustedReuse, sharedEvents, build>>
Deploy ==
  /\ build = 0 /\ build' = 1
  /\ UNCHANGED <<context, marker, localMarker, stage, checked, reused, trustedReuse, sharedEvents, verifiedTail>>
AppendVerifiedTail ==
  /\ stage = "idle" /\ context = InitialContext /\ marker = context /\ localMarker
  /\ context' = TailContext /\ marker' = TailContext /\ verifiedTail' = TRUE
  /\ UNCHANGED <<localMarker, stage, checked, reused, trustedReuse, sharedEvents, build>>
Restart ==
  /\ stage \in {"checked", "ready"} /\ stage' = "idle"
  /\ checked' = InitialContext /\ reused' = FALSE /\ trustedReuse' = FALSE
  /\ UNCHANGED <<context, marker, localMarker, sharedEvents, build, verifiedTail>>
Start == /\ stage = "idle" /\ stage' = "checking"
         /\ UNCHANGED <<context, marker, localMarker, checked, reused, trustedReuse, sharedEvents, build, verifiedTail>>
MarkerMatches == \A f \in Fields : (IgnoreAuthority /\ f = "authority") \/ marker[f] = context[f]
Check ==
  /\ stage = "checking" /\ stage' = "checked" /\ checked' = context
  /\ reused' = (MarkerMatches /\ (localMarker \/ TrustRemoteMarker))
  /\ trustedReuse' = (localMarker /\ marker = context)
  /\ UNCHANGED <<context, marker, localMarker, sharedEvents, build, verifiedTail>>
Retry ==
  /\ stage = "checked" /\ checked # context /\ ~IgnoreRace /\ ~DropRetry
  /\ stage' = "checking"
  /\ UNCHANGED <<context, marker, localMarker, checked, reused, trustedReuse, sharedEvents, build, verifiedTail>>
Commit ==
  /\ stage = "checked" /\ (checked = context \/ IgnoreRace)
  /\ stage' = "ready" /\ marker' = checked /\ localMarker' = TRUE
  /\ sharedEvents' = IF PublishMarker /\ marker # checked THEN 1 ELSE sharedEvents
  /\ UNCHANGED <<context, checked, reused, trustedReuse, build, verifiedTail>>
Next == (\E f \in Fields : Modify(f)) \/ RemoteClaim \/ Deploy \/ AppendVerifiedTail
        \/ Restart \/ Start \/ Check \/ Retry \/ Commit
TypeOK == /\ context \in [Fields -> {0, 1}] /\ marker \in [Fields -> {0, 1}]
          /\ checked \in [Fields -> {0, 1}] /\ stage \in {"idle", "checking", "checked", "ready"}
          /\ localMarker \in BOOLEAN /\ reused \in BOOLEAN /\ trustedReuse \in BOOLEAN
          /\ sharedEvents \in {0, 1} /\ build \in {0, 1} /\ verifiedTail \in BOOLEAN
Spec == Init /\ [][Next]_vars

\* Storage checks and enabled local steps eventually run. Each field changes
\* at most once. Restart can interrupt an attempt and leave it idle.
FairSpec == Spec /\ WF_vars(Check) /\ WF_vars(Retry) /\ WF_vars(Commit)

OpenEventuallySettles ==
  (stage \in {"checking", "checked"}) ~> (stage \in {"ready", "idle"})

ReadyUsesCurrentContext == stage = "ready" => checked = context
ReuseRequiresLocalExactAdmission == stage = "ready" /\ reused => trustedReuse
MarkerRenewalIsSilent == sharedEvents = 0
UnchangedReloadDoesNotReplay == stage = "ready" /\ context = InitialContext => reused
VerifiedTailDoesNotReplay == stage = "ready" /\ verifiedTail => reused
=========================================================
