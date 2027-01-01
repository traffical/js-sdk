---
"@traffical/core": patch
"@traffical/js-client": patch
"@traffical/node": patch
---

Fix decision events of a control group being dropped as duplicates.

Decision events were deduplicated by unit and assigned values only. When an
experiment started (or a unit became eligible for one) while a client was
running, a control unit got the same values as before, so its new decision
looked like a repeat and was not sent for up to `decisionDeduplicationTtlMs`.
Decisions of the other allocations were sent, which skewed assignment counts.

The key now depends on the outcome: the values, and the policy and allocation
of each requested layer. For policies that decide with a probability, the
probability, the model version and the logged context count too, so a
contextual bandit reports each context it decided in. An unchanged outcome is
still reported once per TTL.

`@traffical/core` adds `DecisionDeduplicator.hashDecision(decision)` and the
optional `metadata.outcomeContextFields`. If you use `DecisionDeduplicator`
directly, pass it `hashDecision` instead of `hashAssignments`.
