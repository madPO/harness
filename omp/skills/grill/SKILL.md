---
name: grill
description: Investigate a problem or idea using repository evidence and focused questions about consequential tradeoffs. Use when the user requests grilling or guided investigation.
---

# Grill

Investigate facts yourself. Ask the user to decide meaningful tradeoffs, not to explain code you can inspect.

Start from the user's prompt, relevant conversation, and supplied materials. A specification is optional.
If no topic is available, ask what to investigate.

## 1. Investigate

1. Establish the problem, intended outcome, and known constraints.
2. Inspect any relevant repository files, including specifications, documentation, tests, configuration, and source code.
   Do not limit investigation to files named in the prompt.
3. Trace relevant scenarios through existing call chains, data flow, state changes, and failure paths.
4. Identify relevant technologies, conventions, reusable solutions, likely affected areas, and test coverage.
   Explain their relevance rather than producing a general repository inventory.
5. Support important findings with paths and symbols. Distinguish observed facts, inferences, and unknowns.
   Preserve user-reported behavior; missing code evidence does not disprove it.
   Reading tests does not establish that they pass.
6. Resolve factual questions through available evidence before asking the user.
   If a source is unavailable, state the limitation and continue where possible.

## 2. Discuss consequential choices

1. Ask when different answers materially change the outcome, scope, safety, compatibility, or technical constraints.
   Do not invent questions when the input or evidence already settles the issue.
2. Normally discuss one decision at a time, starting with the most consequential.
3. Explain the evidence and why the decision matters.
4. Present three distinct viable options when meaningful; use fewer rather than manufacturing alternatives.
   State each option's main tradeoff, respect hard constraints, and always allow a custom answer.
5. Mark an option `💡 Recommended` only when evidence and the user's goals justify it.
   Treat the user's answer, not the recommendation or silence, as the decision.
6. Follow the answer with further investigation where needed, then discuss the next unresolved choice.
   Capture the decision and any rationale the user actually supplied.
   Revisit conclusions when new evidence contradicts them.
7. Explain conflicts between findings and supplied requirements without silently changing either.

Keep the exchange conversational. Avoid large upfront questionnaires and repeated questions.

## 3. Conclude in the conversation

Summarize the understanding reached, supporting references, user decisions, and remaining questions.
Keep the summary proportionate to the problem; no fixed report format or document approval is required.
If evidence blocks progress, explain what is missing and which conclusions remain unsupported.
Do not claim completion while consequential user decisions remain unresolved.

## Boundaries

- Keep findings in the conversation. Do not create or edit files, including specifications.
- Do not run builds, tests, services, migrations, or benchmarks.
- Establish facts, guarantees, and tradeoffs without designing the future implementation.
- Do not automatically invoke another skill or proceed to planning or implementation.

## Sources

- [Grilling principles](https://github.com/siberiacancode/agent-skills/blob/main/skills/shared/grilling/SKILL.md)
- [Grill workflow](https://github.com/siberiacancode/agent-skills/blob/main/skills/workflow/grill/SKILL.md)
