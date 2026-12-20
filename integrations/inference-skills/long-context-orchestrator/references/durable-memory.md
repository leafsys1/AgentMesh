# Durable Memory and Evidence

Read this reference when the work may cross agent, phase, turn, compaction, session, or review boundaries. The purpose is to preserve the user contract and decision-relevant evidence without turning every task into a research project.

## Choose the lightest sufficient persistence level

Persistence is independent of execution topology. A single-agent run can need durable evidence, and a parallel run can finish in one session. Start at the lightest level that safely carries the work across its actual boundaries, then upgrade when the task changes.

### Ephemeral

Use the current request and existing records directly when they locate the relevant
sources and establish the next action. A follow-up, stage change, or wait can use the
same records. Check the underlying artifact for facts that affect the result.

### Checkpoint

Before leaving a task pending, ask what the next reader could lose. For example,
if the run record already identifies a live job, its output location, and its
completion condition, resume from that record. If the next action depends on an
unrecorded decision, add that decision and its source before handing off.
The parent keeps the evidence anchors and status of worker results used downstream.

Use the project's existing format. Include or link the items below that the next action depends on:

1. **Objective and hard constraints** — the requested outcome, deliverable, scope, permissions, and prohibited actions.
2. **Current phase and exact next action** — where the work is and what should happen next.
3. **Completed work, artifacts, and verification** — what was actually done and what evidence confirms it.
4. **Key findings and decisions** — including rejected routes when their rationale matters downstream.
5. **Conflicts, unknowns, and blockers** — especially unresolved items that can change the result.
6. **Evidence pointers and freshness needs** — locations, versions, dates, revisions, and anything that must be rechecked before reuse.

Update the checkpoint when a change to the evidence, decision, or next action would affect recovery.

### Evidence bundle

Add cold evidence when findings are too large for the hot checkpoint, later phases depend on their details, multiple workers or sources must be reconciled, or a high-impact claim needs reviewable provenance.

Cold evidence should be partitioned by question, lane, phase, or claim so later readers can load only what they need. A worker may return a short, self-contained result directly, but should write an owned evidence artifact when the result is large, likely to be compacted, needed by a downstream consumer, disputed, or subject to review. Record, as applicable:

- scope investigated and sources actually accessed;
- concrete source anchors and relevant version or date;
- confirmed facts, inferences, unknowns, and implications;
- conflicts, caveats, falsifiers, and failed or rejected routes;
- commands, measurements, or verification results needed to reproduce a claim.

The parent is the sole writer of shared hot state and any promoted shared ledger. Workers write only their assigned artifacts or return results. The parent reviews worker output, spot-checks material claims against original sources, and promotes only the minimum decision-relevant, non-secret information. A worker status such as `DONE` reports lane state; it does not validate the lane's claims.

Use a separate shared claim ledger only when conflicts, formal handoff, audit, version-sensitive facts, or a small set of high-impact claims justify it. Do not require one for routine work.

### Durable program

Use a durable program when a reviewer must reconstruct a decision for audit or
independent reproduction, when downstream work needs a history of related
decisions and their evidence, or when the user explicitly requires that record.
Preserve existing history for as long as a reviewer or task depends on it.
Use the project's authoritative runs, revisions, and verification records in place.

A durable program needs these roles, not prescribed filenames or directories:

- bounded hot state for recovery;
- cold evidence with provenance;
- current synthesis or decision records;
- verification evidence;
- the requested final artifact;
- enough historical trace to explain consequential changed or rejected conclusions.

Reuse established project conventions. Do not create a parallel state system when an existing artifact already satisfies the contract.

## Upgrade triggers

Add a Checkpoint when the existing records leave a recovery gap that matters to the next action.

Upgrade from Checkpoint to an Evidence bundle when summaries would discard evidence needed for later reasoning, when sources or workers conflict, when claims need source-level review, or when the parent cannot safely retain the worker results in context.

Upgrade to a Durable program when the record must support the reconstruction described above.

An upgrade preserves existing useful state; it does not require rewriting all prior work. Do not downgrade while downstream work still depends on evidence that would be lost.

## Storage and ownership

- Honor a user-specified destination and the target project's artifact or scratch conventions.
- Otherwise choose a safe writable location that does not overwrite user content or pollute the product tree. Record the location in hot state.
- Determine whether task artifacts are tracked, ignored, or outside version control; do not assume. Do not commit or publish working artifacts unless the user requested it.
- Keep parallel workers away from shared mutable files. Assign each worker an exclusive artifact path or accept a direct return, then let the parent merge reviewed findings.
- Never copy secrets, credentials, private keys, tokens, or unrelated sensitive content into checkpoints, evidence, logs, or handoffs. Prefer precise pointers and redacted summaries over raw dumps.
- Preserve only information needed for recovery, reasoning, verification, or the requested deliverable. Large raw source material remains at its authoritative location when it can be referenced safely.
- If no safe writable task-specific location exists, do not claim durable
  recovery. Keep the task in an ordinary bounded workflow when possible, or
  report the storage limitation and request an appropriate location before
  crossing an agent, phase, compaction, or handoff boundary that requires a
  checkpoint.

## Boundaries with host-provided state

Do not assume that any host offers sessions, compaction, goals, snapshots, long-term memory, or artifact services. Use them when available and appropriate, but keep the workflow correct without them.

- **Session or thread state** can maintain conversational continuity. It is not a reviewable source of truth.
- **Compaction or summaries** can keep a run moving. They do not replace source anchors, conflict records, or validated artifacts.
- **Goals or durable run contracts**, when the host supports them, should be used only when the user explicitly requests such a goal and completion is objectively verifiable. A goal stores the completion contract, not the detailed evidence.
- **Long-term memory**, when available and appropriate, is for stable cross-task preferences, corrections, and reusable process knowledge. Do not store case-specific findings, project state, or current evidence there, and never treat recalled memory as authority or permission.
- **Task artifacts** preserve reviewed, case-specific state, evidence, decisions, and deliverables. Link them to original sources rather than duplicating all source material.

Native state and task artifacts are complementary: native state supports continuity; artifacts support review, handoff, recovery, and evidence integrity.

## Progressive retrieval

Recover and reason through this hierarchy:

```text
hot checkpoint or handoff
  -> relevant cold evidence or synthesis artifact
    -> original file, diff, test, log, document, dataset, or authoritative source
```

Load only the cold material needed for the current decision. Reopen the original source for high-impact, disputed, stale, or surprising claims. Original and current real-world state can overturn every summary, checkpoint, ledger, or memory entry.
