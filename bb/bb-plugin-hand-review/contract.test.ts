import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  LIMITS, DEFAULT_COLLECTION_POLICY, DEFAULT_COLLECTION_LIMITS, DEFAULT_DISCLOSURE,
  boundedJson, boundedText, serializedBytes, utf8Bytes,
  commitIdSchema, digestSchema, relativePathSchema, qualifiedRefSchema,
  comparisonMetadataSchema, consentViewSchema, consentSubmissionSchema, consentBindingSchema,
  preflightRecordSchema, executionSchema, collectionLimitsSchema, collectionPolicySchema,
  capturedRevisionSchema, contentStateSchema, manifestSchema, textItemSchema, textItemsSchema,
  evidenceRequestSchema, evidenceMetadataSchema, reportProposalSchema, reportSchema,
  handReviewSubmitInputSchema, hostContract, rpcContract,
  preparationErrorCodeSchema, runStateSchema, terminalRunStateSchema, runSchema,
  nativeMappingSchema, viewedResultSchema, timelineAnchorSchema, selectionInteractionSchema,
} from "./contract";

const digest = "a".repeat(64);
const oid = "b".repeat(40);
const comparison = {
  schemaVersion: 1 as const, repositoryRoot: "/work/repo", selectedRef: "refs/heads/main",
  targetCommit: oid, headCommit: oid, mergeBaseCommit: oid,
};
const execution = {
  schemaVersion: 1 as const, providerId: "provider", model: "model", permissionMode: "auto" as const,
  reasoningLevel: "high", serviceTier: "default", sessionOptions: { fast: false },
};
const consentView = {
  preflightId: "preflight-1", comparison, execution,
  collectionPolicy: DEFAULT_COLLECTION_POLICY, disclosure: DEFAULT_DISCLOSURE,
};
const binding = {
  schemaVersion: 1 as const, threadId: "thread-1", runId: "run-1", generation: 1,
  environmentId: "environment-1", hostId: "host-1", repositoryId: "repo-1",
  comparison, execution, collectionPolicy: DEFAULT_COLLECTION_POLICY, disclosure: DEFAULT_DISCLOSURE,
};
const revision = {
  schemaVersion: 1 as const, oldPath: "src/file.ts", newPath: "src/file.ts",
  base: { mode: "100644", content: { state: "present", digest, byteLength: 3 } },
  final: { mode: "100644", content: { state: "present", digest, byteLength: 3 } },
};
const file = {
  schemaVersion: 1 as const, pathId: "path-1", path: "src/file.ts", previousPath: null,
  changeKind: "modified", binary: false, origin: "tracked", revision, revisionFingerprint: digest,
  textItemIds: ["item-1"], omissionReasons: [],
};
const item = {
  schemaVersion: 1 as const, itemId: "item-1", pathId: "path-1", path: "src/file.ts",
  kind: "source", side: "final", digest, text: "abc", byteLength: 3, lineCount: 1, complete: true,
};
const evidence = {
  schemaVersion: 1 as const, evidenceId: "evidence-1", path: "src/file.ts", side: "final", digest,
  range: { start: 1, end: 1 }, role: "observation", relationship: { kind: "changed", pathId: "path-1" },
};
const investigation = {
  completeness: "incomplete", additionalFilesRead: null, additionalTextBytes: null,
  elapsedMilliseconds: null, limitsReached: [], unfinishedWork: ["Investigate callers."],
};
const proposal = {
  schemaVersion: 1 as const, groups: [],
  unclassified: { files: [{ pathId: "path-1" }], reason: "Intent needs human clarification." },
  analyzedPathIds: [], evidenceRequests: [], investigation,
};

describe("panel launch contract", () => {
  const launch = { schemaVersion: 1, panelId: "panel-review", projectId: "project", hostId: "host",
    workspace: "checkout", headRef: "HEAD", comparisonRef: "refs/heads/main", execution };
  it.each([
    { workspace: "checkout", headRef: "HEAD", comparisonRef: "refs/heads/main" },
    { workspace: "checkout", headRef: "refs/heads/feature", comparisonRef: "refs/remotes/origin/main" },
    { workspace: "worktree", headRef: "refs/remotes/origin/feature", comparisonRef: "refs/heads/main" },
  ])("preserves qualified selections for $workspace and $headRef", (selection) => {
    expect(rpcContract.startReview.input.parse({ ...launch, ...selection })).toEqual({ ...launch, ...selection });
  });
  it.each([
    { panelId: "thread-review" }, { panelId: "panel-/escape" }, { panelId: "" },
    { headRef: "main" }, { headRef: "refs/tags/release" }, { headRef: "refs/heads/main~1" },
    { comparisonRef: "HEAD" }, { comparisonRef: "main" }, { comparisonRef: "refs/heads/../main" },
    { hostId: "" }, { workspace: "reuse" }, { schemaVersion: 2 },
    { execution: { ...execution, model: "" } }, { execution: { ...execution, permissionMode: "unsafe" } },
    { threadId: "source" }, { sourcePath: "/client/supplied" }, { prompt: "Review now" },
    { environment: { type: "reuse", environmentId: "env" } },
  ])("rejects invalid ownership, refs, settings, and obsolete chat arguments %#", (changed) => {
    expect(rpcContract.startReview.input.safeParse({ ...launch, ...changed }).success).toBe(false);
  });
  it("allows panel restoration without inventing a run or model default", () => {
    expect(rpcContract.getPanelReview.input.parse({ schemaVersion: 1, panelId: "panel-review" }))
      .toEqual({ schemaVersion: 1, panelId: "panel-review" });
    expect(rpcContract.getPanelReview.output.parse({ schemaVersion: 1, status: "ok", value: { run: null, settings: null } }))
      .toMatchObject({ status: "ok", value: { run: null, settings: null } });
    expect(rpcContract.getPanelReview.input.safeParse({ schemaVersion: 1, panelId: "real-thread" }).success).toBe(false);
    expect(rpcContract.panelOptions.input.parse({ schemaVersion: 1, projectId: "project" }))
      .toEqual({ schemaVersion: 1, projectId: "project" });
  });
});

describe("versioned source-free preflight and consent", () => {
  it("keeps exact G1 metadata fields and rejects source in preflight", () => {
    expect(comparisonMetadataSchema.parse(comparison)).toEqual(comparison);
    expect(comparisonMetadataSchema.safeParse({ ...comparison, patch: "secret" }).success).toBe(false);
    expect(comparisonMetadataSchema.safeParse({ ...comparison, objectFormat: "sha1" }).success).toBe(false);
    expect(consentViewSchema.parse(consentView)).toEqual(consentView);
    expect(consentViewSchema.safeParse({ ...consentView, branches: [] }).success).toBe(false);
    expect(consentViewSchema.safeParse({ ...consentView, source: "secret" }).success).toBe(false);
  });

  it("supports SHA-256 commit repositories without accepting mixed object formats", () => {
    const sha256 = { ...comparison, targetCommit: digest, headCommit: digest, mergeBaseCommit: digest };
    expect(comparisonMetadataSchema.safeParse(sha256).success).toBe(true);
    expect(comparisonMetadataSchema.safeParse({ ...sha256, headCommit: oid }).success).toBe(false);
    expect(commitIdSchema.safeParse(oid.slice(0, 7)).success).toBe(false);
    expect(digestSchema.safeParse(oid).success).toBe(false);
    expect(digestSchema.safeParse("A".repeat(64)).success).toBe(false);
  });

  it("requires every server-owned consent identity", () => {
    expect(consentBindingSchema.parse(binding)).toEqual(binding);
    for (const field of Object.keys(binding)) {
      const incomplete: Record<string, unknown> = { ...binding };
      delete incomplete[field];
      expect(consentBindingSchema.safeParse(incomplete).success, field).toBe(false);
    }
    expect(preflightRecordSchema.safeParse({
      schemaVersion: 1, preflightId: "preflight-1", binding, createdAt: 1, invalidatedAt: null,
    }).success).toBe(true);
  });

  it("accepts only explicit consent for the prepared selection, not echoed metadata", () => {
    const submission = {
      schemaVersion: 1, runId: "run-1", repositoryId: "repo-1", selectedRef: "refs/heads/main",
      preflightId: "preflight-1", consent: true,
    };
    expect(consentSubmissionSchema.safeParse(submission).success).toBe(true);
    expect(consentSubmissionSchema.safeParse({ ...submission, consent: false }).success).toBe(false);
    expect(consentSubmissionSchema.safeParse({ ...submission, execution }).success).toBe(false);
    expect(consentSubmissionSchema.safeParse({ ...submission, comparison }).success).toBe(false);
  });

  it("pins the displayed collection policy and normal-session disclosure", () => {
    expect(collectionPolicySchema.safeParse(DEFAULT_COLLECTION_POLICY).success).toBe(true);
    expect(collectionPolicySchema.safeParse({ ...DEFAULT_COLLECTION_POLICY, limits: {
      ...DEFAULT_COLLECTION_LIMITS, initialFiles: 201,
    } }).success).toBe(false);
    expect(consentViewSchema.safeParse({ ...consentView, disclosure: {
      ...DEFAULT_DISCLOSURE, wording: "Read-only review",
    } }).success).toBe(false);
    expect(collectionLimitsSchema.safeParse({ ...DEFAULT_COLLECTION_LIMITS, textItemBytes: 1 }).success).toBe(true);
  });

  it("rejects unsupported permission vocabulary and unbounded session-option selections", () => {
    expect(executionSchema.safeParse({ ...execution, permissionMode: "read-only" }).success).toBe(false);
    expect(executionSchema.safeParse({ ...execution, sessionOptions: { dangerous: {} } }).success).toBe(false);
    expect(executionSchema.safeParse({ ...execution, sessionOptions: Object.fromEntries(
      Array.from({ length: 101 }, (_, index) => [`option-${index}`, true]),
    ) }).success).toBe(false);
  });

  it("represents every specified typed preparation failure", () => {
    expect(preparationErrorCodeSchema.options).toEqual([
      "invalid_selection", "missing_ref", "unborn_head", "missing_merge_base", "ambiguous_merge_base",
      "repository_unavailable", "host_unavailable", "comparison_changed", "configuration_unavailable",
      "stale_preflight", "consent_changed",
    ]);
    for (const code of preparationErrorCodeSchema.options) {
      expect(rpcContract.inspectSelection.output.safeParse({ schemaVersion: 1, status: "error", error: {
        schemaVersion: 1, code, message: "Select a stable target and retry.", retryable: true,
      } }).success).toBe(true);
    }
  });
});

describe("literal paths, qualified refs, and strict boundaries", () => {
  it.each(["../secret", "/secret", "src/../secret", "src//file", "src/./file", "C:/secret", "src\\file", "x\0y"])(
    "rejects unsafe repository path %j", (path) => expect(relativePathSchema.safeParse(path).success).toBe(false),
  );
  it("preserves Unicode paths and filenames containing literal Git metacharacters", () => {
    expect(relativePathSchema.parse("源/[literal]*.ts")).toBe("源/[literal]*.ts");
    expect(relativePathSchema.parse("--not-an-option")).toBe("--not-an-option");
  });
  it.each(["main", "refs/tags/v1", "refs/heads/a..b", "refs/heads/a.lock", "refs/heads/a b", "refs/heads/.hidden", "refs/heads/a@{b", "refs/heads/a/"])(
    "rejects invalid selected branch %j", (ref) => expect(qualifiedRefSchema.safeParse(ref).success).toBe(false),
  );
  it("accepts local and remote branch refs", () => {
    expect(qualifiedRefSchema.safeParse("refs/heads/main").success).toBe(true);
    expect(qualifiedRefSchema.safeParse("refs/remotes/origin/feature/name").success).toBe(true);
  });
  it("rejects unknown frontend host/root routing fields", () => {
    const input = { schemaVersion: 1, threadId: "thread-1", runId: "run-1", repositoryId: "repo-1", selectedRef: "refs/heads/main" };
    expect(rpcContract.inspectSelection.input.safeParse(input).success).toBe(true);
    expect(rpcContract.inspectSelection.input.safeParse({ ...input, hostId: "another-host" }).success).toBe(false);
    expect(rpcContract.inspectSelection.input.safeParse({ ...input, rootPath: "/another" }).success).toBe(false);
    expect(rpcContract.prepareReview.input.safeParse({ schemaVersion: 2, threadId: "thread-1" }).success).toBe(false);
  });
  it("requires consented metadata on every capture admission", () => {
    const input = { schemaVersion: 1, rootPath: "/work/repo", selectedRef: "refs/heads/main", limits: DEFAULT_COLLECTION_LIMITS, expectedMetadata: comparison };
    expect(hostContract.captureComparison.input.safeParse(input).success).toBe(true);
    expect(hostContract.captureComparison.input.safeParse({ ...input, expectedMetadata: undefined }).success).toBe(false);
    expect(hostContract.captureComparison.input.safeParse({ ...input, selectedRef: "refs/heads/other" }).success).toBe(false);
  });
});

describe("UTF-8 budgets", () => {
  it("counts UTF-8 rather than JavaScript code units", () => {
    expect(utf8Bytes("é🙂")).toBe(6);
    expect(boundedText(6).safeParse("é🙂").success).toBe(true);
    expect(boundedText(5).safeParse("é🙂").success).toBe(false);
  });
  it("accepts the exact item byte limit and rejects one additional UTF-8 byte", () => {
    const text = "é".repeat(LIMITS.textItemBytes / 2);
    expect(textItemSchema.safeParse({ ...item, text, byteLength: LIMITS.textItemBytes }).success).toBe(true);
    expect(textItemSchema.safeParse({ ...item, text: text + "x", byteLength: LIMITS.textItemBytes + 1 }).success).toBe(false);
    expect(textItemSchema.safeParse({ ...item, text: "é", byteLength: 1 }).success).toBe(false);
    expect(textItemSchema.safeParse({ ...item, complete: false }).success).toBe(false);
  });
  it("admits exactly 2 MiB of whole items and rejects the next byte", () => {
    const items = Array.from({ length: 8 }, (_, index) => ({
      ...item, itemId: `item-${index}`, text: "x".repeat(LIMITS.textItemBytes), byteLength: LIMITS.textItemBytes,
    }));
    expect(textItemsSchema.safeParse(items).success).toBe(true);
    expect(textItemsSchema.safeParse([...items, { ...item, itemId: "overflow", text: "x", byteLength: 1 }]).success).toBe(false);
  });
  it("counts distinct admitted files, not individual side items", () => {
    const items = Array.from({ length: 200 }, (_, index) => ({ ...item, itemId: `item-${index}`, pathId: `path-${index}` }));
    expect(textItemsSchema.safeParse(items).success).toBe(true);
    expect(textItemsSchema.safeParse([...items, { ...item, itemId: "overflow", pathId: "overflow" }]).success).toBe(false);
  });
  it.each([LIMITS.interactionBytes, LIMITS.manifestBytes, LIMITS.reportBytes])(
    "includes JSON escaping and punctuation at the exact %i-byte boundary", (budget) => {
      const schema = boundedJson(z.strictObject({ text: z.string() }), budget);
      const text = "x".repeat(budget - serializedBytes({ text: "" }));
      expect(serializedBytes({ text })).toBe(budget);
      expect(schema.safeParse({ text }).success).toBe(true);
      expect(schema.safeParse({ text: text + "x" }).success).toBe(false);
      expect(schema.safeParse({ text: "\n".repeat(text.length) }).success).toBe(false);
    },
  );
  it("enforces the complete interaction budget even when every individual choice fits", () => {
    const repositories = Array.from({ length: 400 }, (_, index) => ({
      repositoryId: `repo-${index}`, repositoryRoot: `/work/${index}`, label: "é".repeat(100),
      branches: [], branchesTruncated: false,
    }));
    expect(selectionInteractionSchema.safeParse({ schemaVersion: 1, runId: "run-1", threadId: "thread-1",
      repositories, environmentId: "environment-1", host: { hostId: "host-1", label: "Selected host" },
      defaultSelection: null, preparationError: null,
    }).success).toBe(false);
  });
  it("bounds actual serialized report proposals and submission envelopes", () => {
    expect(reportProposalSchema.safeParse(proposal).success).toBe(true);
    const oversized = { ...proposal, investigation: { ...investigation, unfinishedWork: Array(100).fill("é".repeat(8192)) } };
    expect(reportProposalSchema.safeParse(oversized).success).toBe(false);
    expect(handReviewSubmitInputSchema.safeParse({ schemaVersion: 1, runId: "run-1", captureId: "capture-1", proposal }).success).toBe(true);
    expect(reportProposalSchema.safeParse({ ...proposal, execution }).success).toBe(false);
    expect(reportProposalSchema.safeParse({ ...proposal, publishedAt: 42 }).success).toBe(false);
  });
});

describe("capture and evidence distinctions", () => {
  it("keeps absence, omission, and unavailability distinct", () => {
    for (const state of [
      { state: "absent" }, { state: "omitted", reason: "item_byte_limit", digest: null, byteLength: null },
      { state: "unavailable", reason: "File disappeared." }, { state: "present", digest, byteLength: 3 },
    ]) expect(contentStateSchema.safeParse(state).success).toBe(true);
    expect(contentStateSchema.safeParse({ state: "absent", digest }).success).toBe(false);
    expect(contentStateSchema.safeParse({ state: "omitted" }).success).toBe(false);
    expect(capturedRevisionSchema.safeParse({ ...revision, base: { mode: null, content: { state: "present", digest, byteLength: 3 } } }).success).toBe(false);
  });
  it("does not invent remaining totals when enumeration stops", () => {
    const manifest = { schemaVersion: 1, files: [file], completeness: "incomplete", remainingCount: null, limitsReached: ["manifest_entry_limit"] };
    expect(manifestSchema.safeParse(manifest).success).toBe(true);
    expect(manifestSchema.safeParse({ ...manifest, remainingCount: 123 }).success).toBe(false);
    expect(manifestSchema.safeParse({ ...manifest, completeness: "complete", remainingCount: 0 }).success).toBe(true);
    expect(manifestSchema.safeParse({ ...manifest, files: [file, file] }).success).toBe(false);
  });
  it("rejects traversal, reversed ranges, and malformed digests in source references", () => {
    expect(evidenceRequestSchema.safeParse(evidence).success).toBe(true);
    expect(evidenceRequestSchema.safeParse({ ...evidence, path: "../private" }).success).toBe(false);
    expect(evidenceRequestSchema.safeParse({ ...evidence, range: { start: 2, end: 1 } }).success).toBe(false);
    expect(evidenceRequestSchema.safeParse({ ...evidence, range: { start: 0, end: 1 } }).success).toBe(false);
    expect(evidenceRequestSchema.safeParse({ ...evidence, digest: "unverified" }).success).toBe(false);
  });
  it("cannot claim validated evidence beyond the bounded item or known line count", () => {
    const metadata = { ...evidence, captureId: "capture-1", byteLength: 3, lineCount: 1,
      validation: "validated", validatedAt: 1, unavailableReason: null, mode: "100644" };
    expect(evidenceMetadataSchema.safeParse(metadata).success).toBe(true);
    expect(evidenceMetadataSchema.safeParse({ ...metadata, range: { start: 1, end: 2 } }).success).toBe(false);
    expect(evidenceMetadataSchema.safeParse({ ...metadata, byteLength: LIMITS.textItemBytes + 1 }).success).toBe(false);
    expect(evidenceMetadataSchema.safeParse({ ...metadata, validation: "unavailable" }).success).toBe(false);
  });
  it("requires explicit report-deletion confirmation and preserves tombstone outcomes", () => {
    const input = { schemaVersion: 1, threadId: "thread-1", reportId: "report-1" };
    expect(rpcContract.deleteReport.input.safeParse(input).success).toBe(false);
    expect(rpcContract.deleteReport.input.safeParse({ ...input, confirmed: true }).success).toBe(true);
    expect(rpcContract.getReport.output.safeParse({ schemaVersion: 1, status: "ok", value: {
      schemaVersion: 1, state: "deleted", reportId: "report-1", deletedAt: 1, description: "Review report deleted.",
    } }).success).toBe(true);
  });
  it("accepts exactly 512 KiB of valid report JSON and rejects the next byte", () => {
    const unfinishedWork: string[] = [];
    const report = {
      schemaVersion: 1, reportId: "report-1", runId: "run-1", threadId: "thread-1", generation: 1,
      comparison: { schemaVersion: 1, environmentId: "environment-1", hostId: "host-1", repositoryId: "repo-1",
        capture: { schemaVersion: 1, captureId: "capture-1", comparison, capturedAt: 1, fingerprint: digest,
          manifestCompleteness: "complete", capturedFileCount: 1, remainingCount: 0 } },
      execution, publishedAt: 2, groups: [], unclassified: proposal.unclassified,
      coverage: { schemaVersion: 1, collectionCompleteness: "complete", collectedMetadataFiles: 1,
        suppliedTextFiles: 0, suppliedTextBytes: 0, analyzedPathIds: [], metadataOnlyFiles: 1, omittedFiles: 0,
        omissions: [], remainingCount: 0, investigation: { ...investigation, unfinishedWork } },
      evidence: [], empty: false,
    };
    while (LIMITS.reportBytes - serializedBytes(report) > 16 * 1024 + 3) {
      unfinishedWork.push("x".repeat(16 * 1024));
    }
    const overhead = unfinishedWork.length === 0 ? 2 : 3;
    unfinishedWork.push("x".repeat(LIMITS.reportBytes - serializedBytes(report) - overhead));
    expect(serializedBytes(report)).toBe(LIMITS.reportBytes);
    expect(reportSchema.safeParse(report).success).toBe(true);
    unfinishedWork[unfinishedWork.length - 1] += "x";
    expect(reportSchema.safeParse(report).success).toBe(false);
  });
  it("can preview retained evidence without a live capture or frontend-selected host", () => {
    const metadata = { ...evidence, captureId: "capture-1", byteLength: 3, lineCount: 1,
      validation: "validated", validatedAt: 1, unavailableReason: null, mode: "100644" };
    const input = { schemaVersion: 1, rootPath: "/work/repo", comparison, evidence: metadata };
    expect(hostContract.readEvidence.input.safeParse(input).success).toBe(true);
    expect(hostContract.readEvidence.input.safeParse({ ...input, evidence: { ...metadata, path: "../outside" } }).success).toBe(false);
    expect(hostContract.readEvidence.output.safeParse({ schemaVersion: 1, status: "ok", value: {
      schemaVersion: 1, state: "unavailable", reason: "Final content changed.",
      message: "Captured source is no longer available", currentNavigation: { path: "src/file.ts", label: "Current source" },
    } }).success).toBe(true);
  });
  it("keeps all 10,000 primary memberships within the proposal budget without copying revision hashes", () => {
    const large = { ...proposal, unclassified: { ...proposal.unclassified,
      files: Array.from({ length: LIMITS.manifestEntries }, (_, index) => ({ pathId: `p${index.toString(36)}` })),
    } };
    expect(reportProposalSchema.safeParse(large).success).toBe(true);
  });
});

describe("lifecycle and native outcomes", () => {
  it("keeps terminal run states separate from active preparation and execution", () => {
    expect(runStateSchema.safeParse("awaiting_consent").success).toBe(true);
    for (const state of ["completed", "canceled", "failed", "interrupted"]) {
      expect(terminalRunStateSchema.safeParse(state).success).toBe(true);
    }
    expect(terminalRunStateSchema.safeParse("running").success).toBe(false);
  });
  it("preserves completed run anchors after report deletion clears captured metadata", () => {
    const deletedRun = {
      schemaVersion: 1, runId: "run-1", threadId: "thread-1", generation: 1, state: "completed",
      projectId: "project-1", environmentId: "environment-1", hostId: "host-1",
      repositories: [], selection: null, preflight: null, consent: null, comparison: null, execution: null,
      configurationFingerprint: null, workerId: null, captureId: null, workerState: "archived",
      reportId: "report-1", failure: null, createdAt: 1, updatedAt: 3, finishedAt: 2,
    };
    expect(runSchema.safeParse(deletedRun).success).toBe(true);
    expect(runSchema.safeParse({ ...deletedRun, reportId: null }).success).toBe(false);
    expect(runSchema.safeParse({ ...deletedRun, finishedAt: null }).success).toBe(false);
    expect(runSchema.safeParse({ ...deletedRun, state: "running" }).success).toBe(false);
  });
  it("keeps opaque native revisions independent from captured revision records", () => {
    const mapping = { schemaVersion: 1, state: "verified", pathId: "path-1", repositoryRoot: "/work/repo",
      nativePath: "src/file.ts", nativeRevision: "opaque:do-not-parse", capturedRevision: revision,
      target: { type: "all", mergeBaseBranch: "refs/heads/main" }, viewed: false };
    expect(nativeMappingSchema.safeParse(mapping).success).toBe(true);
    expect(nativeMappingSchema.safeParse({ ...mapping, capturedRevision: "opaque:do-not-parse" }).success).toBe(false);
  });
  it("reads native compatibility using only the versioned report ownership identifiers", () => {
    const input = { schemaVersion: 1, threadId: "thread-1", reportId: "report-1" };
    expect(rpcContract.getViewedMappings.input.safeParse(input).success).toBe(true);
    expect(rpcContract.getViewedMappings.input.safeParse({ ...input, hostId: "another-host" }).success).toBe(false);
    expect(rpcContract.getViewedMappings.input.safeParse({ ...input, pathIds: ["path-1"] }).success).toBe(false);
    expect(rpcContract.getViewedMappings.input.safeParse({
      schemaVersion: 1, ownerThreadId: "thread-1", reportId: "report-1",
    }).success).toBe(false);
    expect(rpcContract.getViewedMappings.input.safeParse({
      schemaVersion: 1, threadId: "thread-1", runId: "run-1",
    }).success).toBe(false);
  });
  it("rejects unknown fields in native compatibility responses and individual mappings", () => {
    const mapping = { schemaVersion: 1, state: "verified", pathId: "path-1", repositoryRoot: "/work/repo",
      nativePath: "src/file.ts", nativeRevision: "opaque:do-not-parse", capturedRevision: revision,
      target: { type: "all", mergeBaseBranch: "refs/heads/main" }, viewed: false };
    const response = { schemaVersion: 1, status: "ok", value: { schemaVersion: 1, mappings: [mapping] } };
    expect(rpcContract.getViewedMappings.output.safeParse(response).success).toBe(true);
    expect(rpcContract.getViewedMappings.output.safeParse({
      ...response, value: { ...response.value, marked: true },
    }).success).toBe(false);
    expect(rpcContract.getViewedMappings.output.safeParse({
      ...response, value: { ...response.value, mappings: [{ ...mapping, currentRevision: "unverified" }] },
    }).success).toBe(false);
  });
  it("represents partial human Viewed results without claiming atomic success", () => {
    expect(viewedResultSchema.safeParse({ schemaVersion: 1, outcomes: [
      { pathId: "one", state: "success", viewed: true },
      { pathId: "two", state: "stale_skip", reason: "Captured revision no longer matches." },
      { pathId: "three", state: "failed", error: { schemaVersion: 1, code: "native_unavailable", message: "Host disconnected.", retryable: true } },
    ], refreshed: false, mappings: [] }).success).toBe(true);
  });
  it("persists only a run anchor and short description in the completed interaction", () => {
    const anchor = { schemaVersion: 1, runId: "run-1", description: "Review against refs/heads/main." };
    expect(timelineAnchorSchema.safeParse(anchor).success).toBe(true);
    expect(timelineAnchorSchema.safeParse({ ...anchor, prompt: "source" }).success).toBe(false);
  });
});
