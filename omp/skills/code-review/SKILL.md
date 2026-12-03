---
name: code-review
description: "Orchestrate OMP code reviews, including /review requests, code/PR/changes reviews, and re-reviews after fixes. Delegate to reviewer, conditional specialists, and review-integrator. Render the full result. Read-only."
---

# Code Review

Orchestrate the review; do not review the code yourself. `reviewer` is the canonical general-review role. Criteria and assessment semantics live in `reviewer` and `review-integrator`. Minimize lanes because every lane re-reads the code.

If the user explicitly requests standalone `code-reviewer`, `quality-reviewer`, or `style-reviewer`, route that role as an alternative workflow. Preserve its role-specific report. Do not silently substitute it for a `reviewer` slice or add it to the canonical workflow. Do not force its report into six dimensions. Otherwise, follow the canonical workflow below.

## Steps

1. **Establish the target.** Use the supplied target, repository, files, and diff. If missing, obtain the appropriate branch/base/head comparison, `gh pr diff <n>`, or requested staged/unstaged diff. Plain `git diff` covers unstaged tracked changes only. Do not substitute it for a PR/branch/staged comparison. If you cannot establish the target, report a blocking gap.
2. **Choose re-review when applicable.** Use re-review if this session already reviewed the target and the user requests another review after fixes. Run one `reviewer` over the diff since the last review. Include the previous result in "Previous review:". Run specialists only when their triggers hold for the new diff.
3. **Choose the reviewer count.** Override the request's count. Use one `reviewer` for up to 40 files and 3000 changed lines. Above either threshold, use 2-3 reviewers grouped by module. Group tests with their implementation. Never use more than 3 reviewers.
4. **Run specialists only on clear triggers:**
   - `security-reviewer`: auth/authz code, secrets/crypto, deserialization, new external input surface, dependency changes.
   - `api-reviewer`: public API, wire/event schema, or library surface changes.
   - `performance-reviewer`: requirements state performance targets, or the user asks.
   - `verifier`: the user asks to run tests/verify.
   Otherwise, report "lane not run". `reviewer` already covers basic security and performance.
5. **Run the integrator only if more than one lane ran.** Give one `review-integrator` the same requirements and rules. Include complete, unedited lane results.
6. **Report the adjudicated result** using the format below. A failed specification check blocks approval. Continue the remaining applicable review.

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
Previous review: [only for re-review]
```

## Forbidden

- Do not narrow criteria ("only bugs", "ignore style/nits", own expectations).
- Do not add `code-reviewer`, `quality-reviewer`, `style-reviewer`, `architect`, or `critic` as canonical review lanes. Explicit standalone alternatives follow the routing rule above.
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
body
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
