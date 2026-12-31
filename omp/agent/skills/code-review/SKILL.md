---
name: code-review
description: "Orchestrate OMP code reviews, including /review requests, code/PR/changes reviews, and re-reviews after fixes. Delegate to deep-review-quick, conditional specialists, and deep-review-quick. Render the full result. Read-only."
---

# Code Review

Orchestrate the review; do not review the code yourself. `deep-review-quick` is the canonical general-review role. Criteria and assessment semantics live in `deep-review-quick` and a separate `deep-review-quick` invocation assigned integration responsibility. Minimize lanes because every lane re-reads the code.

If the user explicitly requests legacy standalone `code-reviewer` or `quality-reviewer`, route to `deep-review-quick`; route legacy `style-reviewer` to `deep-review-design` as an alternative workflow. These legacy names are requested aliases, not available identities. Preserve its role-specific report. Do not silently substitute it for a `deep-review-quick` slice or add it to the canonical workflow. Do not force its report into six dimensions. Otherwise, follow the canonical workflow below.

For skill-driven tasks, this skill's Assignment, Verdict, and Output contracts replace the retained roles' manifest, shared-protocol, and report defaults. Command-generated `/deep-review` jobs retain their own manifest/protocol contract.

## Steps

1. **Establish the target.** Use the supplied target, repository, files, and diff. If missing, obtain the appropriate branch/base/head comparison, `gh pr diff <n>`, or requested staged/unstaged diff. Plain `git diff` covers unstaged tracked changes only. Do not substitute it for a PR/branch/staged comparison. If you cannot establish the target, report a blocking gap.
2. **Choose re-review when applicable.** Use re-review if this session already reviewed the target and the user requests another review after fixes. Run one `deep-review-quick` over the diff since the last review. Include the previous result in "Previous review:". Run specialists only when their triggers hold for the new diff.
3. **Choose the reviewer count.** Override the request's count. Use one `deep-review-quick` for up to 40 files and 3000 changed lines. Above either threshold, use 2-3 reviewers grouped by module. Group tests with their implementation. Never use more than 3 reviewers.
4. **Run specialists only on clear triggers:**
   - `deep-review-security`: auth/authz code, secrets/crypto, deserialization, new external input surface, dependency changes.
   - `deep-review-contracts`: public API, wire/event schema, or library surface changes.
   - `deep-review-correctness`: requirements state performance targets, or the user asks.
   - `verifier`: the user asks to run tests/verify.
   Otherwise, report "lane not run". `deep-review-quick` already covers basic security and performance.
5. **Run the integrator only if more than one lane ran.** Give a separate `deep-review-quick` invocation assigned integration responsibility the same requirements and rules. Include complete, unedited lane results.
6. **Report the adjudicated result** using the format below. A failed specification check blocks approval. Continue the remaining applicable review.

## Finding requirements

Apply these requirements to review lanes and integration. Include them in each assignment's Reporting field.

- Make each finding a standalone comment with an exact code location, the issue, and its concrete impact.
- Include **Repro / evidence**: concrete reproduction steps or a verifiable example traced through the relevant code.
- Distinguish observed execution from static evidence. Never imply that unexecuted reproduction steps were tested.
- Include **Possible fix**: the smallest practical correction. Use prose when a reliable patch requires more context.
- Report meaningful convention violations as findings only when supported by an applicable rule or established repository pattern.
- Cite that rule or pattern and explain the concrete consequence of the violation. Classify severity by impact.
- Put personal preferences, permitted code smells, and optional simplifications under Improvements, not Findings.
- Include a concrete benefit and trade-off for each improvement. Omit unsupported preference-only advice.

## Assignment

Fill in the assignment below; add nothing else. Pass the diff once per lane, never the whole request.
```
Target: [mode, base/head or PR, repository]
Files: [assigned files + diff instruction]
Requirements:
[user requirements verbatim, or "none provided"]
Project rules: [paths that exist: AGENTS.md, CONTRIBUTING, testing/style guides]
Other changed files: [paths only]
Verification: [user-requested checks and execution permissions, or "not requested"; identify required proof]
Reporting: [Finding requirements above, verbatim]
Previous review: [only for re-review]
```

## Forbidden

- Do not narrow criteria ("only bugs", "ignore style/nits", own expectations).
- Do not add extra standalone design, architect, or critic lanes as canonical review lanes. Explicit standalone alternatives follow the routing rule above.
- Do not self-review when a lane fails. Report "independent review unavailable" as a blocking gap. Never infer approval or a code defect.
- Do not drop, downgrade, or re-filter adjudicated items as the orchestrator. Do not restate generalized lane claims as verified. The integrator owns evidence-based normalization, deduplication, and explained reclassification. Pass it complete, unedited lane reports.
- Do not edit files or run tests or builds outside `verifier`.

## Verdict

Keep three assessments separate: `overall_correctness` (`correct` / `incorrect` / `not_verified`), `review_verdict`, and `verification_status` (`complete` / `partial` / `not_verified`). Evidence completeness refers to assigned checks. It does not assert that runtime tests ran. Style/test-coverage findings alone do not establish behavioral incorrectness.
Always use the `verification_status` enum. Use `complete` for current, conclusive assigned proof and `partial` for usable proof with gaps. Use `not_verified` for no usable proof, including a routing-only dry run. "Not requested" describes executable verification in its report section. Never use it as an evidence-status value. A static review can have complete evidence without running tests when execution was not required.

Apply disposition in this order:
- REQUEST_CHANGES: confirmed P0–P2 patch findings. Classify findings from impact and evidence, not legacy severity labels.
- BLOCKED: no such finding, but a blocking gap prevents disposition. Examples include an unavailable launched lane, missing required verification, or a failed required check with unresolved patch attribution.
- COMMENT: only P3 findings, improvements, non-blocking gaps, or dimensions `concerns`/`not_verified`.
- APPROVE: no findings, improvements, or gaps; complete required evidence; all dimensions `pass`/`not_applicable`. Treat an unmet approval condition as a gap, not a guessed pass.

A verifier FAIL is not automatically a patch finding. Require causal evidence and a patch anchor. Otherwise, preserve the observed failure and its attribution/limitations as a gap. Pre-existing or environmental failures are not newly introduced defects. Missing proof is never a behavioral FAIL.

## Output

```
## Verdict: [APPROVE / COMMENT / REQUEST_CHANGES / BLOCKED] (confidence x)
[explanation]
Behavioral correctness: [correct / incorrect / not_verified, with scope/evidence boundary]
Verification status: [complete / partial / not_verified; distinguish inspection from execution]
## Dimensions
| Dimension | Status | Evidence |
## Findings
[P#] [kind] title — file:lines
[issue and concrete impact; cite the applicable rule or repository pattern for convention violations]
Repro / evidence: [concrete steps or verifiable example; distinguish static evidence from observed execution]
Possible fix: [smallest practical correction]
## Improvements
[dimension/rule] title — file:lines. Benefit: .. Trade-off: ..
## Gaps
[blocking / non-blocking] title — reason
## Verification
[if executable verification was requested: criterion, exact check/artifact or NOT RUN reason, observed outcome, patch/pre-existing/environmental/unknown attribution, and limitations; if not requested: "not requested"; distinguish requested-but-unavailable from not requested]
## Lanes
[lanes run; "lane not run: reason" for others]
```
Use "none" for empty sections. Add no extra commentary.
