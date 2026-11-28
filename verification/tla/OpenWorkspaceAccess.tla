---------------- MODULE OpenWorkspaceAccess ----------------
EXTENDS TLC

Views == {"before", "handover", "branch", "merged"}
Revocations == {"none", "beforeHandover", "concurrent", "currentOwner"}
Outcomes == {"unchecked", "editor", "visitor", "invalid"}

VARIABLES view, handover, revocation, outcome
vars == <<view, handover, revocation, outcome>>

Init == /\ view = "before" /\ handover = FALSE
        /\ revocation = "none" /\ outcome = "unchecked"

Open(v) == /\ v \in Views /\ v # view
           /\ view' = v /\ outcome' = "unchecked"
           /\ UNCHANGED <<handover, revocation>>
AcceptHandover == /\ ~handover /\ handover' = TRUE /\ outcome' = "unchecked"
                  /\ UNCHANGED <<view, revocation>>
LearnRevocation(r) == /\ r \in Revocations \ {"none"} /\ revocation = "none"
                      /\ r = "currentOwner" => handover
                      /\ revocation' = r /\ outcome' = "unchecked"
                      /\ UNCHANGED <<view, handover>>

HandoverVisible == view \in {"handover", "merged"}
ConcurrentVisible == view \in {"branch", "merged"}
InvalidEvidence ==
  \/ handover /\ ~HandoverVisible
  \/ revocation \in {"concurrent", "currentOwner"} /\ ~ConcurrentVisible
  \/ handover /\ revocation = "concurrent"

Decide ==
  /\ outcome = "unchecked"
  /\ outcome' = IF InvalidEvidence THEN "invalid"
                ELSE IF revocation = "none" THEN "editor" ELSE "visitor"
  /\ UNCHANGED <<view, handover, revocation>>

Next == (\E v \in Views : Open(v)) \/ AcceptHandover
        \/ (\E r \in Revocations : LearnRevocation(r)) \/ Decide
Spec == Init /\ [][Next]_vars
TypeOK == /\ view \in Views /\ handover \in BOOLEAN
          /\ revocation \in Revocations /\ outcome \in Outcomes
VisibleAuthority == outcome \in {"editor", "visitor"} => ~InvalidEvidence
RevokedEditorCannotWrite == outcome = "editor" => revocation = "none"
=============================================================
