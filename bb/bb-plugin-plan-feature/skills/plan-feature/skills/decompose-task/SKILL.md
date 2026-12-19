---
name: decompose-task
description: Turn an architectural plan into executable implementation tasks with sufficient context, explicit dependencies, file ownership, and parallel execution groups. Use when the user requests task decomposition or an implementation plan from an existing design.
---

# Decompose an architectural plan

Translate the supplied architecture into implementation assignments without making workers redesign the solution.
Use the prompt, conversation, and referenced design artifacts. No particular filename, directory, specification format, or previous skill is required.

## 1. Build coherent tasks

1. Extract the requested outcomes, components, contracts, constraints, file map, and delivery requirements from the architecture.
2. Inspect relevant repository files to confirm paths, existing patterns, affected callers, and available checks.
   Do not require the user to explain facts available in the repository.
3. Flag missing architectural decisions or contradictions rather than inventing solutions or assigning design gaps to implementation workers.
   Continue planning unaffected work, but identify blocked tasks explicitly.
4. Group work by use case or coherent capability when useful. Separate shared prerequisites only when genuinely necessary.
   Do not assume every group can be implemented or delivered independently.
5. Size each task as a bounded, verifiable change that one agent can complete with its assigned context.
   Avoid arbitrary line limits, excessive fragmentation, and tasks requiring constant coordination.
6. Include directly affected callers, migrations, integration, and removal of obsolete paths required by the architecture.
   Do not add generic setup, polish, or infrastructure tasks merely to fill a template.

## 2. Give each task an implementation contract

Use local task references such as `T001`, assigned in dependency order. These are not permanent specification identifiers.
Provide a checklist overview with a concrete action and exact file paths for each task.
For each task, include the following details, scaled to its complexity:

| Field | Required context |
| --- | --- |
| Outcome | Delivered behavior and the use case or capability it serves |
| Dependencies | Prerequisite tasks and the artifacts or interfaces they provide |
| Ownership | Exact existing or new paths the worker may edit, including tests where applicable |
| Architectural context | Relevant decisions, existing symbols, patterns, and precise references to supporting design sections |
| Required design | Responsibilities, dependency direction, invariants, and compatibility obligations the worker must preserve |
| Contracts and interactions | Inputs, outputs, types, errors, call chains, and relevant ordering or transaction boundaries |
| Acceptance | Observable conditions covering the task's required outcomes and important failure paths |
| Verification | Relevant commands or checks, expected evidence, verification owner, and when checks run |
| Boundaries | Explicit exclusions, worker-local choices, and conflicts requiring escalation |

Include critical decisions directly when references would leave ambiguity. Do not copy entire design documents into every task.
Cite canonical data constraints with the source and exact entity or field; do not duplicate unchanged rules with conflicting wording.
Specify contracts, not method bodies or detailed algorithms. Leave local implementation choices to the worker.

## 3. Define dependencies and safe parallelism

1. Build an acyclic dependency graph using actual artifact and behavior dependencies, not checklist order alone.
2. Assign one integration owner for shared files and interfaces. Sequence conflicting edits rather than relying on separate agents.
3. Put tasks in a named parallel group only when prerequisites are complete, required contracts are settled, and edit ownership does not conflict.
   Different files alone do not prove independence; check shared interfaces, generated artifacts, migrations, and behavioral dependencies.
4. Mark eligible checklist entries `[P]` and state their parallel group and prerequisites explicitly.
   The marker means parallel within that group, not parallel with every other marked task.
5. Define each task's handoff to dependent tasks, including implemented contracts and completion evidence.
6. Show integration work and final verification after the relevant implementation tasks.
   Individual task completion is not proof that the combined feature works.

## 4. Present and validate the plan

Present an execution overview, task contracts, and integration and verification requirements.
The overview must show task references, dependencies, parallel groups, and owned paths; use a table or dependency diagram as appropriate.
Name shared-file and verification owners by task or role, without assuming particular agents are installed.

Before returning the plan, check that:

- Every requested behavior and architectural change has an implementing task and an acceptance condition.
- Contracts, data constraints, caller migrations, and integration requirements reach the tasks responsible for them.
- Dependencies resolve without cycles, and parallel groups have no hidden ownership or prerequisite conflicts.
- Verification uses relevant existing checks. Add new test tasks only when requested or needed for important edge cases.
- The plan covers the requested scope without silently reducing it to an MVP.
- Blocked tasks and unresolved architectural decisions remain visible rather than being presented as executable.

## Boundaries

- Plan only. Do not launch implementation agents, edit application files, run project checks, or commit.
- Do not automatically invoke other workflows or expand the approved architecture.
- Keep the plan in the conversation unless saving is requested. Do not assume a specification directory.

The plan is ready when workers can execute the tasks without inventing architecture or negotiating conflicting ownership.

## Sources

Adapted from GitHub Spec Kit's [tasks command](https://github.com/github/spec-kit/blob/main/templates/commands/tasks.md)
and [task template](https://github.com/github/spec-kit/blob/main/templates/tasks-template.md).
