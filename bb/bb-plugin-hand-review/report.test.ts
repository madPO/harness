import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_COLLECTION_LIMITS, LIMITS, comparisonIdentitySchema, textItemSchema, evidenceMetadataSchema,
  reportProposalSchema, type ReportValidationContext, type ReportProposal, type CandidateValidation,
} from "./contract";
import { calculateCoverage, validateCandidate } from "./report";

function fixture() {
  const text = "export const value = 2;\n";
  const digest = createHash("sha256").update(text).digest("hex");
  const comparison = comparisonIdentitySchema.parse({
    schemaVersion: 1, environmentId: "env", hostId: "host", repositoryId: "repo", capture: {
      schemaVersion: 1, captureId: "capture", comparison: { schemaVersion: 1, repositoryRoot: "/repo", selectedRef: "refs/heads/main",
        targetCommit: "a".repeat(40), headCommit: "b".repeat(40), mergeBaseCommit: "c".repeat(40) },
      capturedAt: 1, fingerprint: "d".repeat(64), limits: DEFAULT_COLLECTION_LIMITS,
      manifest: { schemaVersion: 1, completeness: "complete", remainingCount: 0, limitsReached: [], files: [{
        schemaVersion: 1, pathId: "p0", path: "src/a.ts", previousPath: null, changeKind: "added", binary: false,
        origin: "untracked", revisionFingerprint: "e".repeat(64), textItemIds: ["item"], omissionReasons: [],
        revision: { schemaVersion: 1, oldPath: null, newPath: "src/a.ts", base: { mode: null, content: { state: "absent" } },
          final: { mode: "100644", content: { state: "present", digest, byteLength: Buffer.byteLength(text) } } },
      }] },
    },
  });
  const revision = comparison.capture.manifest.files[0]!;
  revision.revisionFingerprint = createHash("sha256").update(JSON.stringify(revision.revision)).digest("hex");
  const item = textItemSchema.parse({ schemaVersion: 1, itemId: "item", pathId: "p0", path: "src/a.ts", kind: "source",
    side: "final", digest, text, byteLength: Buffer.byteLength(text), lineCount: 1, complete: true });
  const evidence = evidenceMetadataSchema.parse({ schemaVersion: 1, evidenceId: "e0", captureId: "capture", path: "src/a.ts",
    side: "final", digest, range: { start: 1, end: 1 }, role: "observation", relationship: { kind: "changed", pathId: "p0" },
    mode: "100644", byteLength: item.byteLength, lineCount: 1, validation: "validated", validatedAt: 2, unavailableReason: null });
  const reference = { schemaVersion: 1 as const, evidenceId: evidence.evidenceId, path: evidence.path, side: evidence.side,
    digest: evidence.digest, range: evidence.range, role: evidence.role, relationship: evidence.relationship };
  const proposal = reportProposalSchema.parse({ schemaVersion: 1, groups: [{ id: "g0", title: "Expose a value",
    explanation: "Adds an exported value.", attention: "medium", attentionReason: "Consumers observe the export.",
    keyToReview: "Check the expected value.", files: [{ pathId: "p0" }], crossReferences: [],
    questions: [{ id: "q0", question: "Is two intended?", observations: ["The export equals two."], uncertainty: "Intent needs confirmation.", references: [reference] }], influence: [],
  }], unclassified: { files: [], reason: null }, analyzedPathIds: ["p0"], evidenceRequests: [reference],
    investigation: { completeness: "incomplete", additionalFilesRead: null, additionalTextBytes: null,
      elapsedMilliseconds: null, limitsReached: [], unfinishedWork: ["Inspect callers."] } });
  const context: ReportValidationContext = { comparison, items: [item], evidence: [evidence] };
  return { proposal, context, item, evidence, reference };
}
function issueCodes(result: CandidateValidation) {
  expect(result.state).toBe("invalid");
  return result.state === "invalid" ? result.issues.map((issue) => issue.code) : [];
}

describe("pure report rules", () => {
  it("accepts complete unique classification without mutating inputs", () => {
    const { proposal, context } = fixture();
    const before = JSON.stringify({ proposal, context });
    expect(validateCandidate(proposal, context)).toMatchObject({ state: "valid", coverage: {
      collectedMetadataFiles: 1, suppliedTextFiles: 1, metadataOnlyFiles: 0, omittedFiles: 0, analyzedPathIds: ["p0"],
    } });
    expect(JSON.stringify({ proposal, context })).toBe(before);
  });
  it("requires every captured file exactly once while permitting nonprimary cross-references", () => {
    const { proposal, context } = fixture();
    proposal.groups[0]!.crossReferences = ["p0"];
    expect(validateCandidate(proposal, context).state).toBe("valid");
    proposal.unclassified = { files: [{ pathId: "p0" }], reason: "Uncertain purpose." };
    expect(issueCodes(validateCandidate(proposal, context))).toContain("duplicate_membership");
    proposal.unclassified.files = [];
    proposal.groups = [];
    expect(issueCodes(validateCandidate(proposal, context))).toContain("missing_classification");
    proposal.unclassified.files = [{ pathId: "unknown" }];
    expect(issueCodes(validateCandidate(proposal, context))).toContain("unknown_path");
  });
  it("allows explicit unclassified metadata without pretending text was analyzed", () => {
    const { proposal, context } = fixture();
    const file = context.comparison.capture.manifest.files[0]!;
    file.binary = true; file.textItemIds = []; file.omissionReasons = ["binary"];
    const metadataContext = { ...context, items: [], evidence: [] };
    proposal.groups = []; proposal.evidenceRequests = []; proposal.analyzedPathIds = [];
    proposal.unclassified = { files: [{ pathId: "p0" }], reason: "Binary behavior was not analyzed." };
    expect(validateCandidate(proposal, metadataContext)).toMatchObject({ state: "valid", coverage: {
      suppliedTextFiles: 0, metadataOnlyFiles: 1, omittedFiles: 1, omissions: [{ reason: "binary", files: 1 }],
    } });
    proposal.analyzedPathIds = ["p0"];
    expect(issueCodes(validateCandidate(proposal, metadataContext))).toContain("invalid_coverage");
  });
  it.each(["path", "digest", "side", "range", "role", "relationship"] as const)("rejects citation %s substitution", (field) => {
    const { proposal, context } = fixture();
    const ref = proposal.groups[0]!.questions[0]!.references[0]!;
    switch (field) {
      case "path": ref.path = "src/other.ts"; break;
      case "digest": ref.digest = "f".repeat(64); break;
      case "side": ref.side = "base"; break;
      case "range": ref.range = { start: 1, end: 2 }; break;
      case "role": ref.role = "demonstrated_failure"; break;
      case "relationship": ref.relationship = { kind: "unchanged", captureId: "other" }; break;
    }
    expect(issueCodes(validateCandidate(proposal, context))).toContain("invalid_reference");
  });
  it("rejects evidence bound to a different capture or an absent side", () => {
    const { proposal, context, evidence } = fixture();
    evidence.captureId = "other";
    expect(issueCodes(validateCandidate(proposal, context))).toContain("invalid_reference");
    evidence.captureId = "capture"; evidence.side = "base";
    proposal.evidenceRequests[0]!.side = "base";
    proposal.groups[0]!.questions[0]!.references[0]!.side = "base";
    expect(issueCodes(validateCandidate(proposal, context))).toContain("revision_mismatch");
  });
  it("keeps unavailable validation outcomes but prohibits citing unavailable evidence", () => {
    const { proposal, context, evidence } = fixture();
    evidence.validation = "unavailable"; evidence.unavailableReason = "Source cannot be read.";
    expect(issueCodes(validateCandidate(proposal, context))).toContain("unavailable_evidence");
    proposal.groups[0]!.questions[0]!.references = [];
    expect(validateCandidate(proposal, context).state).toBe("valid");
  });
  it("binds unchanged Influence to registered immutable capture metadata", () => {
    const { proposal, context, evidence } = fixture();
    const entry = { ...evidence, evidenceId: "consumer", path: "src/consumer.ts", role: "dependency" as const,
      relationship: { kind: "unchanged" as const, captureId: "capture" } };
    const ref = { schemaVersion: 1 as const, evidenceId: entry.evidenceId, path: entry.path, side: entry.side,
      digest: entry.digest, range: entry.range, role: entry.role, relationship: entry.relationship };
    const nextContext = { ...context, evidence: [...context.evidence, entry] };
    proposal.evidenceRequests.push(ref);
    proposal.groups[0]!.influence.push({ id: "i0", observedDependency: "Consumer imports the value.", possibleConsequence: "Displayed output may change.",
      recommendation: "Check consumer expectations.", uncertainty: "Runtime usage is unknown.", references: [ref] });
    expect(validateCandidate(proposal, nextContext).state).toBe("valid");
    entry.relationship.captureId = "stale";
    expect(issueCodes(validateCandidate(proposal, nextContext))).toContain("invalid_reference");
  });
  it("rejects duplicate IDs, duplicate analyzed paths and forged supplied text", () => {
    const { proposal, context, item } = fixture();
    proposal.groups[0]!.questions[0]!.id = "g0";
    proposal.analyzedPathIds.push("p0");
    expect(issueCodes(validateCandidate(proposal, context))).toContain("duplicate_id");
    item.text = item.text.replace("2", "3");
    expect(issueCodes(validateCandidate(proposal, context))).toContain("invalid_coverage");
  });
  it("cannot call unknown measurements, reached limits or unfinished work complete", () => {
    const { proposal, context } = fixture();
    proposal.investigation.completeness = "complete";
    expect(issueCodes(validateCandidate(proposal, context))).toContain("invalid_coverage");
    proposal.investigation = { completeness: "complete", additionalFilesRead: 0, additionalTextBytes: 0,
      elapsedMilliseconds: 1, limitsReached: [], unfinishedWork: [] };
    expect(validateCandidate(proposal, context).state).toBe("valid");
    proposal.investigation.limitsReached = ["Time guidance reached."];
    expect(issueCodes(validateCandidate(proposal, context))).toContain("invalid_coverage");
    proposal.investigation.completeness = "not_performed"; proposal.investigation.additionalFilesRead = 1;
    expect(issueCodes(validateCandidate(proposal, context))).toContain("invalid_coverage");
  });
  it("preserves unknown remaining counts and deduplicates per-file omission reasons", () => {
    const { proposal, context } = fixture();
    const manifest = context.comparison.capture.manifest;
    manifest.completeness = "incomplete"; manifest.remainingCount = null;
    const file = manifest.files[0]!;
    file.omissionReasons = ["item_byte_limit", "item_byte_limit"];
    file.revision.final.content = { state: "omitted", reason: "item_byte_limit", digest: "a".repeat(64), byteLength: 300000 };
    proposal.analyzedPathIds = [];
    expect(calculateCoverage(proposal, { ...context, items: [] })).toMatchObject({
      collectionCompleteness: "incomplete", remainingCount: null, omittedFiles: 1,
      omissions: [{ reason: "item_byte_limit", files: 1 }],
    });
  });
  it("rejects omitted material from analyzed coverage even with admitted metadata", () => {
    const { proposal, context } = fixture();
    context.comparison.capture.manifest.files[0]!.omissionReasons = ["initial_text_limit"];
    expect(issueCodes(validateCandidate(proposal, context))).toContain("invalid_coverage");
  });
  it("enforces strict schemas and serialized UTF-8 report budgets", () => {
    const { proposal, context } = fixture();
    expect(issueCodes(validateCandidate({ ...proposal, rawSource: "private source" }, context))).toContain("malformed_report");
    const oversized = { ...proposal, extra: "界".repeat(LIMITS.reportBytes / 2) };
    expect(issueCodes(validateCandidate(oversized, context))).toContain("oversized_report");
  });
  it("represents a complete empty comparison without fabricated groups", () => {
    const { context } = fixture();
    context.comparison.capture.manifest.files = [];
    const proposal: ReportProposal = { schemaVersion: 1, groups: [], unclassified: { files: [], reason: null }, analyzedPathIds: [], evidenceRequests: [],
      investigation: { completeness: "not_performed", additionalFilesRead: 0, additionalTextBytes: 0, elapsedMilliseconds: 0, limitsReached: [], unfinishedWork: [] } };
    expect(validateCandidate(proposal, { ...context, items: [], evidence: [] })).toMatchObject({ state: "valid", coverage: { collectedMetadataFiles: 0, suppliedTextBytes: 0 } });
  });

  it("binds renamed base references to the old literal path", () => {
    const { proposal, context, item, evidence } = fixture();
    const file = context.comparison.capture.manifest.files[0]!;
    file.changeKind = "renamed"; file.origin = "tracked"; file.previousPath = "src/old.ts";
    file.revision.oldPath = "src/old.ts";
    file.revision.base = structuredClone(file.revision.final);
    file.revisionFingerprint = createHash("sha256").update(JSON.stringify(file.revision)).digest("hex");
    item.side = "base"; item.path = "src/old.ts";
    evidence.side = "base"; evidence.path = "src/old.ts";
    proposal.evidenceRequests[0]!.side = "base"; proposal.evidenceRequests[0]!.path = "src/old.ts";
    const citation = proposal.groups[0]!.questions[0]!.references[0]!;
    citation.side = "base"; citation.path = "src/old.ts";
    expect(validateCandidate(proposal, context).state).toBe("valid");
    citation.path = file.path;
    expect(issueCodes(validateCandidate(proposal, context))).toContain("invalid_reference");
  });

  it("refuses partial text retrieval instead of silently understating supplied coverage", () => {
    const { proposal, context } = fixture();
    proposal.analyzedPathIds = [];
    expect(issueCodes(validateCandidate(proposal, { ...context, items: [] }))).toContain("invalid_coverage");
  });

  it.each(["fingerprint", "size", "mode", "line-count"] as const)("rejects inconsistent captured or evidence %s", (field) => {
    const { proposal, context, item, evidence } = fixture();
    if (field === "fingerprint") context.comparison.capture.manifest.files[0]!.revisionFingerprint = "0".repeat(64);
    if (field === "size") evidence.byteLength++;
    if (field === "mode") evidence.mode = "100755";
    if (field === "line-count") item.lineCount++;
    const result = validateCandidate(proposal, context);
    expect(result.state).toBe("invalid");
  });

  it("enforces lower capture-specific text budgets", () => {
    const { proposal, context } = fixture();
    context.comparison.capture.limits = { ...context.comparison.capture.limits, textItemBytes: 1 };
    expect(issueCodes(validateCandidate(proposal, context))).toContain("invalid_coverage");
  });

  it("does not mistake submodule metadata for analyzed source", () => {
    const { proposal, context } = fixture();
    const file = context.comparison.capture.manifest.files[0]!;
    file.revision.final.mode = "160000";
    file.revisionFingerprint = createHash("sha256").update(JSON.stringify(file.revision)).digest("hex");
    expect(issueCodes(validateCandidate(proposal, context))).toContain("invalid_coverage");
  });

  it("rejects cyclic proposals and keeps multibyte validation messages within the boundary budget", () => {
    const { proposal, context } = fixture();
    const cyclic: { value?: unknown } = {};
    cyclic.value = cyclic;
    expect(issueCodes(validateCandidate(cyclic, context))).toContain("malformed_report");
    const result = validateCandidate({ ...proposal, ["界".repeat(2000)]: true }, context);
    expect(result.state).toBe("invalid");
    if (result.state === "invalid") for (const issue of result.issues) {
      expect(Buffer.byteLength(issue.message)).toBeLessThanOrEqual(1024);
      expect(Buffer.byteLength(issue.path)).toBeLessThanOrEqual(1024);
    }
  });

  it("checks source ranges against admitted text rather than trusting a forged line count", () => {
    const { proposal, context, evidence } = fixture();
    evidence.lineCount = 2; evidence.range = { start: 2, end: 2 };
    proposal.evidenceRequests[0]!.range = { start: 2, end: 2 };
    proposal.groups[0]!.questions[0]!.references[0]!.range = { start: 2, end: 2 };
    expect(issueCodes(validateCandidate(proposal, context))).toContain("invalid_reference");
  });
});
