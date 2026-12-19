---
name: plan-feature
description: "Coordinate the explicitly requested four-stage BB planning workflow: describe, grill, architecture, and tasks, with human gates in the origin thread."
---

# Human-gated feature planning

Use this skill only when the user requests this complete four-stage BB planning workflow.
A request for an ordinary code change does not authorize this workflow.
Independent requests for `describe-feature`, `grill`, `make-architect`, or `decompose-task` remain independent.
Do not take over unrelated tasks or automatically start implementation after planning.

## Ownership and prerequisites

The origin/main BB thread owns conversation context, user questions, approval records, and authorized document saves.
Workers return structured drafts, evidence references, and separate unresolved questions.
Workers never contact the user, request approval, send thread messages, or launch nested workers.
All workers are read-only, including during clarification and revision.
These are behavioral boundaries, not operating-system permission enforcement.

1. Use a BB project thread with an execution environment and the workflows plugin enabled.
2. Enable the plugin with `bb plugin enable workflows` if setup requires it.
3. Read the installed BB workflows skill and its run-lifecycle reference before executing workflow commands.
4. Resolve the actual injected `SKILL.md` file's directory on the execution host, including BB's materialized worker copies.
5. Confirm the bundled workflow, every required skill, and the template exist beneath that directory.
6. Validate the exact complete bundled workflow source before running.
7. Repeat validation before another invocation if the workflow source changes; never replace source during an active planning sequence.

### Load and preserve the bundled source

Read `workflow/plan-feature.js` relative to the actual injected skill directory.
Keep its complete JavaScript text as `workflowSource`.
Set `skillRoot` to the absolute forward-slash path of `skills/` beneath that same directory.
Validate with `bb workflows validate --script "$workflow_source"`, where the variable contains that exact complete source.
Invoke `bb_workflow_run` with `{script: workflowSource, args: {...}}`.
Use bundled inline mode exclusively for every invocation and human gate.
Never use `name`, `scriptPath`, or CLI `--file`; BB has no global named-workflow catalog.
Missing or unreadable bundled resources block progress; never fall back to source-checkout, project, or standalone global resources.

Required files are `describe-feature/SKILL.md`, `grill/SKILL.md`, `make-architect/SKILL.md`, and `decompose-task/SKILL.md`.
The required template is `describe-feature/templates/spec-template.md`.
Resolve every required file beneath the absolute bundled `skillRoot`.
Paths use normalized forward slashes, including absolute POSIX or Windows drive paths and spaces.
Never use backslashes, traversal segments, URI roots, or incomplete drive roots.

Keep the exact source text and bundled root throughout all human gates.
Never resolve from a server-side plugin path, assume a checkout location, or change into a source checkout.
Do not copy resources into the target project or change project configuration during invocation.
Repository investigation and specification destinations always remain within the origin project.
Absolute bundle access permits reading skills only, not project writes outside the origin.
Missing required files block progress; never substitute another skill, template, URI, or remembered text.
Workers inherit the origin model and provider. Do not invent an explicit model override.
Server-placed BB harness threads cannot currently validate or run workflows.
Native sandbox access must permit reading the bundle on the execution host.
Installing this plugin does not repair bridge permissions or grant sandbox access.

## Start and collect each result

1. Include the user's request, confirmed constraints, and relevant conversation context in `request`.
2. Start `bb_workflow_run` with `{script: workflowSource, args: {request: "...", skillRoot: bundledRoot}}`.
3. Always supply the absolute bundled `skillRoot`; never rely on the workflow runtime's legacy default.
4. Copy the successful tool response's `previewDirective` exactly once as a standalone assistant-response line.
5. Track the returned run ID and inspect compact status with `bb workflows status <run-id>`.
6. Retrieve the full returned State before presenting or acting on a draft.
7. Present the full current artifact content, destination, evidence, and separate unresolved questions in the origin thread.

CLI equivalent, using the exact previously read source and correctly serialized arguments:

```sh
bb workflows run --script "$workflow_source" --args "$workflow_args"
```

`workflow_args` must contain the request and absolute bundled `skillRoot`.
Read and serialize paths without shell interpolation into JSON; preserve spaces in paths.
Run validation and invocation from the origin project, not the bundle directory.

Completion notifications can be truncated and delivered more than once.
Treat compact status as authoritative for run completion, not as the complete artifact.
Read the complete result from bounded history when the notification omits any State or draft content.
Redirect history before inspecting it; never dump full prompt history into the conversation:

```sh
history_file=$(mktemp "${TMPDIR:-/tmp}/bb-plan-feature-history.XXXXXX")
bb workflows history <run-id> --cursor 0 --limit 100 > "$history_file"
```

Inspect that file with bounded file-navigation reads.
Use the final page record's `nextCursor` for another bounded page when needed.
Refresh an active run from cursor zero rather than assuming old pages include later results.
Deduplicate completion handling by run ID and stage/revision before saving documents or starting another run.
A repeated notice never authorizes another save, approval, or invocation.

## Carry State across human gates

Every completed invocation returns State directly, not a wrapper or only a draft.
Keep the entire returned State intact for the next invocation:

- `version`, `request`, `skillRoot`, `stage`, and `status`;
- every artifact's `revision`, `status`, `content`, `destination`, `questions`, `evidence`, and recorded approval.

Use a new bundled inline invocation for each human gate.
Always pass the exact `script: workflowSource` for every `answer`, `approve`, and `revise` invocation below.
Carry the complete State unchanged, including its immutable absolute bundled `skillRoot`.
Never rebase bundle paths or replace inline source between gates.
If execution-host relocation makes the stored bundle root unavailable, stop and report the limitation.
This protocol returns between gates; it does not provide a native persistent pause awaiting user input.
Do not use `resumeRunId` or CLI `--resume` to deliver answers, approvals, or revisions.
BB cache replay is not this workflow's human-gate mechanism.
Never reconstruct State from a summary, truncate content, or silently change an approved artifact.
If the full State cannot be recovered, report the limitation instead of fabricating continuation data.

### Clarify

1. Present `needs_input` questions in the origin/main thread.
2. Ask at most three describe questions per round, with relevant options and implications.
3. Normally discuss one consequential grill choice at a time; allow a custom answer.
4. Reuse supplied answers and distinguish actual decisions from recommendations.
5. Continue with `{action: "answer", state: State, feedback: "Actual answers and relevant context"}`.

`answer` invokes only the same stage and increments its revision.
It requires nonblank feedback and a `needs_input` or `blocked` current state.
For `blocked`, explain missing evidence or prerequisites and resolve reachable limitations before retrying.
Never approve or advance blocked results.
Do not turn missing implementation knowledge into describe questions.
Describe captures intent and may list specification destinations; it must not investigate application source.

### Approve and advance

1. Confirm the current artifact is ready, with no unanswered questions.
2. Show the complete current draft and proposed destination before requesting approval.
3. Obtain explicit user approval of that exact stage, revision, full content, and destination.
4. Record the user's actual verbatim approval quote; never invent or paraphrase a quote as approval.
5. Save an approved describe specification using the procedure below, before advancing.
6. Invoke only the immediate next stage using the exact approval envelope.

The continuation arguments are:

```text
{
  action: "approve",
  state: State,
  approval: {
    stage: State.stage,
    revision: currentArtifact.revision,
    content: currentArtifact.content,
    destination: currentArtifact.destination,
    quote: actualVerbatimUserApproval
  }
}
```

Use actual JSON values when calling the workflow; the notation above describes fields, not literal arguments.
The script rejects mismatches before dispatch but cannot authenticate a quoted message.
The main thread must establish that the real user approved the exact draft and path.
Silence, worker readiness, recommendations, and previous revisions are not approval.
Do not approve `needs_input`, `blocked`, or completed tasks.
Ready describe, grill, and architecture results await human approval; no automatic progression occurs.
Ready tasks produce `complete`; present the full plan without launching implementation.

### Save the approved specification

Only the main thread may save the explicitly approved describe specification.

1. Confirm the artifact contains the complete approved specification and exact approved destination.
2. Recheck `specs/` and the destination immediately before writing.
3. Reuse an existing feature destination only when the user or conversation explicitly identifies that feature.
4. Never infer feature identity from matching names or overwrite another feature.
5. If a collision requires another path, use `revise` for describe and obtain renewed approval of the resulting draft/path.
6. Create only necessary directories after approval and save exactly the approved content.
7. Return a link to the saved specification and record the successful save for that stage/revision.
8. Invoke `approve` only after the save succeeds.

If a repeated notification arrives after saving, do not repeat the write.
If a save fails, report the failure and do not advance.
A changed draft or destination requires renewed approval, even when only the path changes.
Grill findings, architecture, and tasks remain conversational unless the user requests saving those planning documents.
Saving those documents never authorizes application edits.

### Revise and rewind

1. Identify the earliest existing stage affected by a requested change or new evidence.
2. Invoke `{action: "revise", state: State, targetStage: "describe", feedback: "Actual requested changes"}` with that target.
3. Omit `targetStage` when revising the current stage.
4. Present the complete revised artifact and repeat clarification or approval as required.

`revise` requires nonblank feedback and targets the current or an earlier existing stage.
It increments the target revision and clears the target approval and all later artifacts and approvals.
Never patch upstream State while keeping downstream approval records.
If an approved, saved specification changes, obtain renewed approval before replacing its content.
Do not automatically delete or overwrite a previously saved specification after rewinding.

## Stage boundaries and completion

Canonical skills supply stage methodology; do not duplicate or replace their instructions here.
The workflow adds human gates and read-only workers around those canonical skills.

- Describe produces intent and the specification destination, without source investigation.
- Grill gathers repository evidence and consequential choices, without designing future architecture.
- Architecture settles implementation contracts without implementing code.
- Tasks translates settled architecture into executable assignments without executing them.

Do not run application builds, tests, services, migrations, or commits as part of these planning stages.
The main thread may save explicitly authorized planning documents, not application changes.
Report draft status, approval status, saved paths, evidence limits, and unresolved questions honestly.
Planning completion is not implementation completion or runtime verification.
