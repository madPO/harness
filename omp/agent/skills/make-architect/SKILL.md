---
name: make-architect
description: Propose an implementation architecture for a supplied task, grounded in existing project code and conventions. Use when the user requests architectural solutions or a technical design before implementation.
---

# Make an architecture

Design an implementation architecture for the supplied task. Use the project's established approach unless the task requires a departure.
Specifications and previous findings are optional context, not prerequisites.

## 1. Develop architectural solutions

1. Inspect relevant repository files while developing the design, including files not named in the prompt.
   Find similar features and examine their abstractions, directory structure, naming, and dependency direction.
2. Reuse existing patterns for data access, validation, authorization, error handling, integrations, and testing where they fit.
   Cite paths and symbols supporting important reuse decisions.
3. Define the necessary components, their responsibilities, and how they collaborate to deliver the requested behavior.
   Introduce new abstractions only when existing ones cannot reasonably serve the task.
4. Explain departures from project conventions and the concrete limitations that require them.
5. Present meaningful architectural alternatives with required changes, dependencies, risks, and tradeoffs. Recommend an approach with reasons.
   Do not manufacture alternatives when one straightforward approach clearly fits.
   For unresolved consequential choices, present the decision explicitly rather than hiding an assumption.

## 2. Research missing capabilities when necessary

1. Identify the specific capability gap before considering a new technology.
2. Check whether existing project dependencies can satisfy it.
3. Research viable alternatives using version-appropriate primary sources and cite those sources.
4. Recommend a choice based on compatibility, operational needs, security, and maintenance costs.
   Do not introduce a dependency merely because another technology is familiar.

Skip this research when the existing technology is sufficient.

## 3. Present the architectural plan

Explain the selected approach and how its parts work together to deliver the requested outcomes.
Include only applicable areas, with detail proportional to the task:

| Area | Design details |
| --- | --- |
| Components | Responsibilities, boundaries, and dependency direction |
| Data | Models, schema changes, constraints, ownership, and migrations |
| Interfaces | Inputs, outputs, relevant types, errors, and compatibility obligations |
| Interactions | Proposed call chains, service communication, and side-effect boundaries |
| Execution guarantees | Ordering, transactions, concurrency, cancellation, and resource ownership where relevant |
| File map | Existing files to change, approved new paths, responsibilities, and affected callers |
| Delivery | Rollout order, compatibility requirements, and migration constraints |
| Verification | Relevant existing checks, required coverage, and expected completion evidence |

Use declaration-only signatures when they clarify contracts. Do not write method bodies or detailed algorithms.
Identify obsolete paths and callers that must migrate; avoid leaving competing implementations or compatibility shims without a requirement.
Make unresolved decisions and evidence limits explicit. Do not call the plan implementation-ready until architectural decisions are settled.

## Boundaries

- Inspect code to inform design, not to produce a separate repository investigation report or reconstruct requirements.
- Do not automatically invoke grilling, feature-description, or task-decomposition workflows.
- Do not implement changes, edit application files, or run builds, tests, services, migrations, or benchmarks.
- Keep the plan in the conversation unless the user requests a saved document. Do not assume an output directory.
- Distinguish design proposals from verified behavior. Reading code or tests is not runtime verification.

The plan is complete when implementation requires local coding decisions, not missing architectural decisions.
