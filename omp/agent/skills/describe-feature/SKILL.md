---
name: describe-feature
description: Turn a change request into a short-lived Situation–Behavior–Impact specification with use cases. Use when the user requests feature specification or clarification. Resolve questions and obtain approval before saving.
---

# Describe a feature

Capture the user's intent, not an implementation plan.
Use the change description and relevant conversation; ask for a description only if none is available.
The specification is a short-lived, branch-local working agreement, not a permanent requirements registry.

## 1. Draft the specification

1. Read `skill://describe-feature/templates/spec-template.md`.
   If skill URIs are unavailable, resolve `templates/spec-template.md` relative to this skill's directory.
   If the template is unavailable, report the missing input rather than substituting another template.
2. Fill only the template's three top-level sections:
   - **Situation:** Relevant context, current behavior, and the problem.
   - **Behavior:** Desired behavior, expressed through use cases and concrete scenarios.
   - **Impact:** Who or what is affected, and what changes for each.
3. Give each use case an actor, goal, trigger, relevant preconditions, main interaction, and important alternative or failure outcomes.
   Express acceptance scenarios as **Given / When / Then**, covering the main and stated alternative outcomes.
   Make each use case independently verifiable without assuming independent implementation or deployment.
4. Include as many use cases, scenarios, and descriptively titled impacts as the request needs.
   Impact can include faster operation, new opportunities, corrected defects, future capabilities, limitations, or adverse effects—not just benefits.
   Distinguish expected effects from measured results.
5. Put confirmed context and constraints in Situation, and confirmed behavior and exclusions in Behavior.
   Preserve explicit technical constraints without treating them as verified project facts.
6. Keep the draft proportionate to the change. Remove unused placeholders and optional fields.
   Do not add identifiers, administrative metadata, separate checklists, uncertainty sections, or implementation disclaimers.

## 2. Clarify and agree

1. Resolve missing intent, scope, affected subjects, and acceptance conditions needed to complete the specification.
   Reuse answers already supplied. Do not invent capabilities, targets, consequential defaults, or unconfirmed requirements.
2. Ask at most three questions per round, ordered by consequence.
   Explain relevant context, viable options, and implications; allow a custom answer.
   Recommend an option only when justified. Keep remaining questions in the conversation rather than guessing answers.
3. Revise the conversational draft as answers arrive.
   Keep unanswered questions outside the specification. Do not save while clarification remains unresolved.
4. Generate the destination as described below, then show the complete draft and proposed path.
   Check for omissions, contradictions, unsupported assumptions, and missing scenarios before requesting approval.
5. Obtain explicit approval of the current draft and path.
   Changes require renewed approval; silence and unanswered questions are not approval.

## 3. Choose a unique destination

Save at `./specs/<feature-name>/specs.md`, relative to the project root.

1. Generate a concise, descriptive, lowercase kebab-case feature name from the request.
2. Check existing directories under `./specs/`.
   Reuse one only when the user or conversation explicitly identifies it as this feature.
   Matching names alone do not establish that two requests describe the same feature.
3. Otherwise, choose an unused name, adding a meaningful qualifier or numeric suffix when necessary.

## 4. Save the agreed content

1. Confirm all clarification questions are answered and the user explicitly approved the current draft and destination.
   Leave existing specifications unchanged until approval. Do not create the feature directory beforehand.
2. Recheck the destination before writing. Never overwrite another feature.
   If a collision requires a new path, obtain approval for the revised destination.
3. Create only the necessary directories and save exactly the approved specification.
4. Return a link to the saved file. If clarification or approval is pending, report that state without claiming a save.

## Boundaries

- Treat user-reported behavior as input. Do not investigate the repository to prove or disprove it during this skill.
- Do not turn missing implementation knowledge into unanswered specification questions.
- Do not create or switch branches, stage files, commit, or modify project configuration.
- Do not automatically start investigation, architecture, task decomposition, or implementation.

## Sources

Adapted from GitHub Spec Kit's [specify command](https://github.com/github/spec-kit/blob/main/templates/commands/specify.md)
and [specification template](https://github.com/github/spec-kit/blob/main/templates/spec-template.md).
