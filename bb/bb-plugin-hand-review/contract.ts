import { defineRpcContract } from "@get-bb/plugin-sdk";
import type { BbPluginApi, PluginAgentConfiguration } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import { z } from "zod";

// Browser-safe calculations. Serialized budgets count JSON syntax and UTF-8 bytes.
export const SCHEMA_VERSION = 1 as const;
export const LIMITS = Object.freeze({
  manifestEntries: 10_000,
  manifestBytes: 4 * 1024 * 1024,
  initialFiles: 200,
  initialTextBytes: 2 * 1024 * 1024,
  textItemBytes: 256 * 1024,
  reportBytes: 512 * 1024,
  interactionBytes: 64 * 1024,
  investigationFiles: 50,
  investigationTextBytes: 2 * 1024 * 1024,
  investigationMilliseconds: 5 * 60 * 1000,
  failedRunRetentionMilliseconds: 30 * 24 * 60 * 60 * 1000,
});
const encoder = new TextEncoder();
export const utf8Bytes = (text: string): number => encoder.encode(text).byteLength;
export const serializedBytes = (value: unknown): number => utf8Bytes(JSON.stringify(value));
export function boundedJson<S extends z.ZodType>(schema: S, maxBytes: number) {
  return schema.refine((value) => serializedBytes(value) <= maxBytes, {
    message: `Serialized JSON exceeds ${maxBytes} UTF-8 bytes`,
  });
}
export function boundedText(maxBytes: number) {
  return z.string().max(maxBytes).refine((value) => utf8Bytes(value) <= maxBytes, {
    message: `Text exceeds ${maxBytes} UTF-8 bytes`,
  });
}
const version = z.literal(SCHEMA_VERSION);
export const idSchema = z.string().min(1).max(200).regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/);
// Compact IDs keep exhaustive membership below the report budget at 10,000 files.
export const pathIdSchema = idSchema.max(16);
export const timestampSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const shortText = boundedText(1024).min(1);
const explanation = boundedText(16 * 1024).min(1);
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const digestSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const commitIdSchema = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
export const objectFormatSchema = z.enum(["sha1", "sha256"]);
export const relativePathSchema = boundedText(4096).min(1).refine((path) =>
  !path.startsWith("/") && !path.includes("\\") && !path.includes("\0") &&
  !/^[A-Za-z]:/.test(path) && path.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
{ message: "Expected a literal repository-relative path without traversal" });
export const rootPathSchema = boundedText(4096).min(1).refine((path) =>
  !path.includes("\0") && (path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path)),
{ message: "Expected an absolute repository root" });
export const qualifiedRefSchema = boundedText(1024).refine((ref) =>
  /^refs\/(heads|remotes)\/.+/.test(ref) &&
  !/[\x00-\x20\x7f~^:?*\[\\]/.test(ref) && !ref.includes("..") && !ref.includes("@{") &&
  !ref.endsWith("/") && !ref.endsWith(".") &&
  ref.split("/").every((part) => part.length > 0 && !part.startsWith(".") && !part.endsWith(".lock")),
{ message: "Expected a fully qualified local or remote-tracking branch ref" });

export const preparationErrorCodeSchema = z.enum([
  "invalid_selection", "missing_ref", "unborn_head", "missing_merge_base", "ambiguous_merge_base",
  "repository_unavailable", "host_unavailable", "comparison_changed", "configuration_unavailable",
  "stale_preflight", "consent_changed",
]);
export const errorCodeSchema = z.enum([
  ...preparationErrorCodeSchema.options,
  "not_found", "forbidden", "not_ready", "canceled", "interrupted", "invalid_state", "stale_generation",
  "capture_unavailable", "capture_inconsistent", "unresolved_conflicts", "invalid_report", "invalid_evidence",
  "evidence_unavailable", "digest_mismatch", "limit_exceeded", "analysis_failed", "missing_submission",
  "native_unavailable", "native_incompatible", "storage_error",
]);
export const preparationErrorSchema = z.strictObject({
  schemaVersion: version, code: preparationErrorCodeSchema, message: shortText, retryable: z.boolean(),
});
export const reviewErrorSchema = z.strictObject({
  schemaVersion: version, code: errorCodeSchema, message: shortText, retryable: z.boolean(),
});
export function outcomeSchema<S extends z.ZodType>(value: S) {
  return z.discriminatedUnion("status", [
    z.strictObject({ schemaVersion: version, status: z.literal("ok"), value }),
    z.strictObject({ schemaVersion: version, status: z.literal("error"), error: reviewErrorSchema }),
  ]);
}
export function preparationOutcomeSchema<S extends z.ZodType>(value: S) {
  return z.discriminatedUnion("status", [
    z.strictObject({ schemaVersion: version, status: z.literal("ok"), value }),
    z.strictObject({ schemaVersion: version, status: z.literal("error"), error: preparationErrorSchema }),
  ]);
}

// G1 intentionally has exactly these six fields; the OID width carries object format.
export const comparisonMetadataSchema = z.strictObject({
  schemaVersion: version,
  repositoryRoot: rootPathSchema,
  selectedRef: qualifiedRefSchema,
  targetCommit: commitIdSchema,
  headCommit: commitIdSchema,
  mergeBaseCommit: commitIdSchema,
}).refine((value) => value.targetCommit.length === value.headCommit.length &&
  value.targetCommit.length === value.mergeBaseCommit.length,
{ message: "Comparison commit identities must use one repository object format" });
export const inspectComparisonResultSchema = preparationOutcomeSchema(comparisonMetadataSchema);
export const branchChoiceSchema = z.strictObject({
  ref: qualifiedRefSchema, label: shortText, kind: z.enum(["local", "remote"]),
}).refine((branch) => branch.ref.startsWith(branch.kind === "local" ? "refs/heads/" : "refs/remotes/"), {
  message: "Branch kind must agree with the qualified ref",
});
export const repositoryInspectionSchema = boundedJson(z.strictObject({
  schemaVersion: version, repositoryRoot: rootPathSchema, objectFormat: objectFormatSchema,
  branches: z.array(branchChoiceSchema).max(LIMITS.manifestEntries), branchesTruncated: z.boolean(),
}), LIMITS.manifestBytes);
export const repositoryChoiceSchema = z.strictObject({
  repositoryId: idSchema, repositoryRoot: rootPathSchema, label: shortText,
  branches: z.array(branchChoiceSchema).max(LIMITS.manifestEntries), branchesTruncated: z.boolean(),
});
export const executionSchema = boundedJson(z.strictObject({
  schemaVersion: version, providerId: idSchema, model: boundedText(1024).min(1),
  permissionMode: z.enum(["accept-edits", "auto", "full"]),
  reasoningLevel: boundedText(200).min(1), serviceTier: boundedText(200).min(1),
  sessionOptions: z.record(boundedText(200).min(1), z.union([boundedText(1024), z.boolean()]))
    .refine((options) => Object.keys(options).length <= 100, { message: "Too many session options" }),
}), 32 * 1024);
export const panelIdSchema = idSchema.refine((id) => id.startsWith("panel-"), {
  message: "Expected a panel-owned review ID",
});
export const panelLaunchSchema = z.strictObject({
  schemaVersion: version, panelId: panelIdSchema, projectId: idSchema, hostId: idSchema,
  workspace: z.enum(["checkout", "worktree"]),
  headRef: z.union([z.literal("HEAD"), qualifiedRefSchema]),
  comparisonRef: qualifiedRefSchema, execution: executionSchema,
});
export const collectionLimitsSchema = z.strictObject({
  manifestEntries: z.number().int().min(1).max(LIMITS.manifestEntries),
  manifestBytes: z.number().int().min(1).max(LIMITS.manifestBytes),
  initialFiles: z.number().int().min(1).max(LIMITS.initialFiles),
  initialTextBytes: z.number().int().min(1).max(LIMITS.initialTextBytes),
  textItemBytes: z.number().int().min(1).max(LIMITS.textItemBytes),
});
export const DEFAULT_COLLECTION_LIMITS = Object.freeze({
  manifestEntries: LIMITS.manifestEntries, manifestBytes: LIMITS.manifestBytes,
  initialFiles: LIMITS.initialFiles, initialTextBytes: LIMITS.initialTextBytes, textItemBytes: LIMITS.textItemBytes,
});
export const collectionPolicySchema = z.strictObject({
  schemaVersion: version, policyVersion: z.literal(1),
  limits: z.strictObject({
    manifestEntries: z.literal(LIMITS.manifestEntries), manifestBytes: z.literal(LIMITS.manifestBytes),
    initialFiles: z.literal(LIMITS.initialFiles), initialTextBytes: z.literal(LIMITS.initialTextBytes),
    textItemBytes: z.literal(LIMITS.textItemBytes),
  }),
});
export const DEFAULT_COLLECTION_POLICY = Object.freeze({
  schemaVersion: SCHEMA_VERSION, policyVersion: 1 as const, limits: DEFAULT_COLLECTION_LIMITS,
});
export const NORMAL_SESSION_DISCLOSURE = [
  "Review uses a fresh ordinary agent session with this thread's configuration.",
  "The initial payload includes up to 200 changed files and 2 MiB of repository text.",
  "Each text item is limited to 256 KiB.",
  "The agent may investigate beyond this payload and run scripts outside the reviewed worktree.",
  "Review instructions prohibit source edits, but permissions do not enforce read-only access.",
  "Additional reads and provider retention follow your normal BB configuration.",
].join("\n");
export const disclosureSchema = z.strictObject({
  schemaVersion: version, disclosureVersion: z.literal(1), wording: z.literal(NORMAL_SESSION_DISCLOSURE),
});
export const DEFAULT_DISCLOSURE = Object.freeze({
  schemaVersion: SCHEMA_VERSION, disclosureVersion: 1 as const, wording: NORMAL_SESSION_DISCLOSURE,
});
// No catalog, source, arbitrary host, or client-supplied execution settings in G1.
export const consentViewSchema = boundedJson(z.strictObject({
  preflightId: idSchema, comparison: comparisonMetadataSchema, execution: executionSchema,
  collectionPolicy: collectionPolicySchema, disclosure: disclosureSchema,
}), LIMITS.interactionBytes);
export const inspectSelectionResultSchema = boundedJson(preparationOutcomeSchema(consentViewSchema), LIMITS.interactionBytes);
export const consentBindingSchema = boundedJson(z.strictObject({
  schemaVersion: version, threadId: idSchema, runId: idSchema, generation: count,
  environmentId: idSchema, hostId: idSchema, repositoryId: idSchema,
  comparison: comparisonMetadataSchema, execution: executionSchema,
  collectionPolicy: collectionPolicySchema, disclosure: disclosureSchema,
}), LIMITS.interactionBytes);
export const preflightRecordSchema = boundedJson(z.strictObject({
  schemaVersion: version, preflightId: idSchema, binding: consentBindingSchema,
  createdAt: timestampSchema, invalidatedAt: timestampSchema.nullable(),
}), LIMITS.interactionBytes);
export const consentRecordSchema = z.strictObject({
  schemaVersion: version, preflightId: idSchema, binding: consentBindingSchema,
  consentVersion: z.literal(1), consentedAt: timestampSchema,
});
export const consentSubmissionSchema = boundedJson(z.strictObject({
  schemaVersion: version, runId: idSchema, repositoryId: idSchema,
  selectedRef: qualifiedRefSchema, preflightId: idSchema, consent: z.literal(true),
}), LIMITS.interactionBytes);
export const selectionInteractionSchema = boundedJson(z.strictObject({
  schemaVersion: version, runId: idSchema, threadId: idSchema,
  repositories: z.array(repositoryChoiceSchema).max(LIMITS.manifestEntries),
  environmentId: idSchema, host: z.strictObject({ hostId: idSchema, label: shortText }),
  defaultSelection: z.strictObject({ repositoryId: idSchema, selectedRef: qualifiedRefSchema }).nullable(),
  preparationError: preparationErrorSchema.nullable(),
}), LIMITS.interactionBytes);
export const timelineAnchorSchema = boundedJson(z.strictObject({
  schemaVersion: version, runId: idSchema, description: boundedText(1024).min(1),
}), LIMITS.interactionBytes);

export const omissionReasonSchema = z.enum([
  "manifest_entry_limit", "manifest_byte_limit", "initial_file_limit", "initial_text_limit", "item_byte_limit",
  "binary", "submodule", "unavailable", "invalid_encoding", "unsupported_type",
]);
export const sideSchema = z.enum(["base", "final"]);
export const gitModeSchema = z.enum(["100644", "100755", "120000", "160000"]);
export const contentStateSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("absent") }),
  z.strictObject({ state: z.literal("present"), digest: digestSchema, byteLength: count }),
  z.strictObject({ state: z.literal("omitted"), reason: omissionReasonSchema, digest: digestSchema.nullable(), byteLength: count.nullable() }),
  z.strictObject({ state: z.literal("unavailable"), reason: shortText }),
]);
export const capturedSideSchema = z.strictObject({ mode: gitModeSchema.nullable(), content: contentStateSchema })
  .refine((side) => (side.mode === null) === (side.content.state === "absent"), {
    message: "Only an absent side has no Git mode",
  });
export const capturedRevisionSchema = z.strictObject({
  schemaVersion: version, oldPath: relativePathSchema.nullable(), newPath: relativePathSchema.nullable(),
  base: capturedSideSchema, final: capturedSideSchema,
}).refine((revision) => revision.oldPath !== null || revision.newPath !== null, { message: "Revision needs a path" })
  .refine((revision) => (revision.oldPath === null) === (revision.base.content.state === "absent") &&
    (revision.newPath === null) === (revision.final.content.state === "absent"), { message: "Paths must agree with side absence" });
export const capturedFileSchema = z.strictObject({
  schemaVersion: version, pathId: pathIdSchema, path: relativePathSchema, previousPath: relativePathSchema.nullable(),
  changeKind: z.enum(["added", "modified", "deleted", "renamed", "type_changed", "mode_changed"]),
  binary: z.boolean(), origin: z.enum(["tracked", "untracked"]), revision: capturedRevisionSchema,
  revisionFingerprint: digestSchema,
  textItemIds: z.array(idSchema).max(LIMITS.initialFiles * 3),
  omissionReasons: z.array(omissionReasonSchema).max(20),
}).refine((file) => file.path === (file.revision.newPath ?? file.revision.oldPath) &&
  file.previousPath === (file.changeKind === "renamed" ? file.revision.oldPath : null),
{ message: "Manifest paths must agree with captured revision" });
export const manifestSchema = boundedJson(z.strictObject({
  schemaVersion: version, files: z.array(capturedFileSchema).max(LIMITS.manifestEntries),
  completeness: z.enum(["complete", "incomplete"]),
  remainingCount: count.nullable(), limitsReached: z.array(omissionReasonSchema).max(20),
}), LIMITS.manifestBytes).refine((manifest) =>
  manifest.completeness === "complete" ? manifest.remainingCount === 0 : manifest.remainingCount === null,
{ message: "Stopped enumeration has unknown remaining count; complete enumeration has zero remaining" })
  .refine((manifest) => new Set(manifest.files.map((file) => file.pathId)).size === manifest.files.length,
{ message: "Duplicate captured path ID" });
export const textItemSchema = z.strictObject({
  schemaVersion: version, itemId: idSchema, pathId: pathIdSchema, path: relativePathSchema,
  kind: z.enum(["source", "patch"]), side: z.enum(["base", "final", "comparison"]),
  digest: digestSchema, text: boundedText(LIMITS.textItemBytes), byteLength: count,
  lineCount: count, complete: z.literal(true),
}).refine((item) => item.byteLength === utf8Bytes(item.text), { message: "Text byte count does not match UTF-8 content" })
  .refine((item) => item.kind === "patch" ? item.side === "comparison" : item.side !== "comparison", {
    message: "Patches use comparison side; source uses base or final side",
  });
export const textItemsSchema = z.array(textItemSchema).max(LIMITS.initialFiles * 3)
  .refine((items) => items.reduce((bytes, item) => bytes + item.byteLength, 0) <= LIMITS.initialTextBytes,
{ message: "Initial text exceeds aggregate UTF-8 budget" })
  .refine((items) => new Set(items.map((item) => item.pathId)).size <= LIMITS.initialFiles,
{ message: "Initial text exceeds changed-file count" })
  .refine((items) => new Set(items.map((item) => item.itemId)).size === items.length, { message: "Duplicate text item ID" });
export const captureSchema = z.strictObject({
  schemaVersion: version, captureId: idSchema, comparison: comparisonMetadataSchema,
  capturedAt: timestampSchema, fingerprint: digestSchema, manifest: manifestSchema,
  limits: collectionLimitsSchema,
});
export const comparisonIdentitySchema = z.strictObject({
  schemaVersion: version, environmentId: idSchema, hostId: idSchema, repositoryId: idSchema,
  capture: captureSchema,
});
// Reports link the retained manifest without charging its independent 4 MiB budget twice.
export const captureSummarySchema = z.strictObject({
  schemaVersion: version, captureId: idSchema, comparison: comparisonMetadataSchema,
  capturedAt: timestampSchema, fingerprint: digestSchema,
  manifestCompleteness: z.enum(["complete", "incomplete"]), capturedFileCount: count.max(LIMITS.manifestEntries),
  remainingCount: count.nullable(),
}).refine((capture) => capture.manifestCompleteness === "complete" ? capture.remainingCount === 0 : capture.remainingCount === null,
{ message: "Capture summary must preserve manifest completeness" });
export const reportComparisonSchema = z.strictObject({
  schemaVersion: version, environmentId: idSchema, hostId: idSchema, repositoryId: idSchema,
  capture: captureSummarySchema,
});
export const captureMismatchSchema = z.strictObject({
  kind: z.enum(["metadata", "membership", "mode", "content", "evidence", "missing_capture"]),
  path: relativePathSchema.nullable(), message: shortText,
});
export const captureValidationSchema = z.discriminatedUnion("state", [
  z.strictObject({ schemaVersion: version, state: z.literal("matching"), fingerprint: digestSchema }),
  z.strictObject({ schemaVersion: version, state: z.literal("changed"), mismatches: z.array(captureMismatchSchema).min(1).max(LIMITS.manifestEntries) }),
]);

export const lineRangeSchema = z.strictObject({ start: z.number().int().positive(), end: z.number().int().positive() })
  .refine((range) => range.end >= range.start, { message: "Line ranges are inclusive and ordered" });
export const evidenceRoleSchema = z.enum(["observation", "dependency", "demonstrated_failure"]);
export const captureRelationshipSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("changed"), pathId: pathIdSchema }),
  z.strictObject({ kind: z.literal("unchanged"), captureId: idSchema }),
]);
export const evidenceRequestSchema = z.strictObject({
  schemaVersion: version, evidenceId: idSchema, path: relativePathSchema, side: sideSchema,
  digest: digestSchema, range: lineRangeSchema, role: evidenceRoleSchema,
  relationship: captureRelationshipSchema,
});
export const sourceReferenceSchema = evidenceRequestSchema;
export const evidenceMetadataSchema = z.strictObject({
  schemaVersion: version, evidenceId: idSchema, captureId: idSchema, path: relativePathSchema,
  side: sideSchema, digest: digestSchema, range: lineRangeSchema, role: evidenceRoleSchema,
  relationship: captureRelationshipSchema, mode: gitModeSchema, byteLength: count, lineCount: count,
  validation: z.enum(["validated", "unavailable"]), validatedAt: timestampSchema,
  unavailableReason: shortText.nullable(),
}).refine((evidence) => evidence.validation === "validated"
  ? evidence.unavailableReason === null && evidence.range.end <= evidence.lineCount && evidence.byteLength <= LIMITS.textItemBytes
  : evidence.unavailableReason !== null, { message: "Evidence outcome must agree with availability, range, and item budget" });
export const evidenceValidationSchema = z.discriminatedUnion("state", [
  z.strictObject({ schemaVersion: version, state: z.literal("validated"), evidence: evidenceMetadataSchema.refine((e) => e.validation === "validated") }),
  z.strictObject({ schemaVersion: version, state: z.literal("unavailable"), evidenceId: idSchema, reason: shortText }),
  z.strictObject({ schemaVersion: version, state: z.literal("rejected"), evidenceId: idSchema, error: reviewErrorSchema }),
]);
export const evidencePreviewSchema = z.discriminatedUnion("state", [
  z.strictObject({ schemaVersion: version, state: z.literal("available"), evidence: evidenceMetadataSchema,
    text: boundedText(LIMITS.textItemBytes), source: z.enum(["active_capture", "verified_base", "verified_final"]) })
    .refine((preview) => preview.evidence.validation === "validated" && utf8Bytes(preview.text) === preview.evidence.byteLength,
      { message: "Available previews require validated evidence and exact UTF-8 byte length" }),
  z.strictObject({ schemaVersion: version, state: z.literal("unavailable"), reason: shortText,
    message: z.literal("Captured source is no longer available"),
    currentNavigation: z.strictObject({ path: relativePathSchema, label: z.literal("Current source") }).nullable() }),
  z.strictObject({ schemaVersion: version, state: z.literal("deleted"), message: shortText }),
]);

const references = z.array(sourceReferenceSchema).max(100);
export const groupMembershipSchema = z.strictObject({ pathId: pathIdSchema });
export const questionSchema = z.strictObject({
  id: idSchema, question: explanation, observations: z.array(explanation).min(1).max(50),
  uncertainty: explanation, references,
});
export const influenceSchema = z.strictObject({
  id: idSchema, observedDependency: explanation, possibleConsequence: explanation,
  recommendation: explanation, uncertainty: explanation, references: references.refine((refs) => refs.length > 0),
});
export const groupSchema = z.strictObject({
  id: idSchema, title: shortText, explanation, attention: z.enum(["low", "medium", "high"]),
  attentionReason: explanation, keyToReview: explanation,
  files: z.array(groupMembershipSchema).min(1).max(LIMITS.manifestEntries),
  crossReferences: z.array(pathIdSchema).max(LIMITS.manifestEntries),
  questions: z.array(questionSchema).max(100), influence: z.array(influenceSchema).max(100),
});
export const unclassifiedSchema = z.strictObject({ files: z.array(groupMembershipSchema).max(LIMITS.manifestEntries), reason: explanation.nullable() })
  .refine((value) => value.files.length === 0 || value.reason !== null, { message: "Unclassified material requires an explanation" });
export const investigationSchema = z.strictObject({
  completeness: z.enum(["complete", "incomplete", "not_performed"]),
  additionalFilesRead: count.nullable(), additionalTextBytes: count.nullable(), elapsedMilliseconds: count.nullable(),
  limitsReached: z.array(shortText).max(100), unfinishedWork: z.array(explanation).max(100),
});
export const reportProposalSchema = boundedJson(z.strictObject({
  schemaVersion: version, groups: z.array(groupSchema).max(LIMITS.manifestEntries), unclassified: unclassifiedSchema,
  analyzedPathIds: z.array(pathIdSchema).max(LIMITS.initialFiles),
  evidenceRequests: z.array(evidenceRequestSchema).max(1000), investigation: investigationSchema,
}), LIMITS.reportBytes);
export const coverageSchema = z.strictObject({
  schemaVersion: version, collectionCompleteness: z.enum(["complete", "incomplete"]),
  collectedMetadataFiles: count, suppliedTextFiles: count, suppliedTextBytes: count.max(LIMITS.initialTextBytes),
  analyzedPathIds: z.array(pathIdSchema).max(LIMITS.initialFiles),
  metadataOnlyFiles: count, omittedFiles: count,
  omissions: z.array(z.strictObject({ reason: omissionReasonSchema, files: count })).max(20),
  remainingCount: count.nullable(), investigation: investigationSchema,
});
export const reportSchema = boundedJson(z.strictObject({
  schemaVersion: version, reportId: idSchema, runId: idSchema, threadId: idSchema, generation: count,
  comparison: reportComparisonSchema, execution: executionSchema, publishedAt: timestampSchema,
  groups: z.array(groupSchema).max(LIMITS.manifestEntries), unclassified: unclassifiedSchema,
  coverage: coverageSchema, evidence: z.array(evidenceMetadataSchema).max(1000),
  empty: z.boolean(),
}).refine((report) => !report.empty || (report.comparison.capture.manifestCompleteness === "complete" &&
  report.comparison.capture.capturedFileCount === 0 && report.groups.length === 0 && report.unclassified.files.length === 0),
{ message: "Empty reports require a complete empty comparison" }), LIMITS.reportBytes);
export const validationIssueSchema = z.strictObject({
  code: z.enum(["unknown_path", "duplicate_membership", "missing_classification", "revision_mismatch", "invalid_reference",
    "unavailable_evidence", "invalid_coverage", "duplicate_id", "oversized_report", "malformed_report"]),
  path: boundedText(1024), message: shortText,
});
export const candidateValidationSchema = z.discriminatedUnion("state", [
  z.strictObject({ schemaVersion: version, state: z.literal("valid"), proposal: reportProposalSchema, coverage: coverageSchema }),
  z.strictObject({ schemaVersion: version, state: z.literal("invalid"), issues: z.array(validationIssueSchema).min(1).max(1000) }),
]);

export const runStateSchema = z.enum([
  "prepared", "awaiting_consent", "collecting", "dispatching", "running", "validating",
  "completed", "canceled", "failed", "interrupted",
]);
export const terminalRunStateSchema = z.enum(["completed", "canceled", "failed", "interrupted"]);
export const TERMINAL_RUN_STATES: readonly RunState[] = ["completed", "canceled", "failed", "interrupted"];
export const workerStateSchema = z.enum(["not_spawned", "active", "stopping", "stopped", "archived", "unknown"]);
export const runSchema = z.strictObject({
  schemaVersion: version, runId: idSchema, threadId: idSchema, generation: count, state: runStateSchema,
  projectId: idSchema, environmentId: idSchema, hostId: idSchema,
  repositories: z.array(repositoryChoiceSchema).max(LIMITS.manifestEntries),
  selection: z.strictObject({ repositoryId: idSchema, selectedRef: qualifiedRefSchema }).nullable(),
  preflight: preflightRecordSchema.nullable(), consent: consentRecordSchema.nullable(),
  comparison: comparisonIdentitySchema.nullable(), execution: executionSchema.nullable(),
  configurationFingerprint: digestSchema.nullable(), workerId: idSchema.nullable(), captureId: idSchema.nullable(),
  workerState: workerStateSchema, reportId: idSchema.nullable(), failure: reviewErrorSchema.nullable(),
  createdAt: timestampSchema, updatedAt: timestampSchema, finishedAt: timestampSchema.nullable(),
  // For panel runs, threadId is a logical panel ID, never a BB thread.
  panel: z.strictObject({ settings: panelLaunchSchema }).optional(),
}).refine((run) => TERMINAL_RUN_STATES.includes(run.state) === (run.finishedAt !== null), {
  message: "Only terminal runs have a finish timestamp",
}).refine((run) => run.state !== "completed" || run.reportId !== null, {
  message: "Completed runs require a report ID, including after report deletion",
}).refine((run) => !run.panel || (run.threadId === run.panel.settings.panelId &&
  run.projectId === run.panel.settings.projectId && run.hostId === run.panel.settings.hostId), {
  message: "Panel settings must match their durable owner, project, and host",
});
// Public run views exclude authoritative consent records, branch catalogs, and source.
export const runViewSchema = z.strictObject({
  schemaVersion: version, runId: idSchema, threadId: idSchema, generation: count, state: runStateSchema,
  comparison: comparisonMetadataSchema.nullable(), reportId: idSchema.nullable(),
  workerState: workerStateSchema, failure: reviewErrorSchema.nullable(),
  createdAt: timestampSchema, updatedAt: timestampSchema, finishedAt: timestampSchema.nullable(),
});
export const reportLookupSchema = z.discriminatedUnion("state", [
  z.strictObject({ schemaVersion: version, state: z.literal("available"), report: reportSchema, comparison: comparisonIdentitySchema }),
  z.strictObject({ schemaVersion: version, state: z.literal("deleted"), reportId: idSchema, deletedAt: timestampSchema, description: shortText }),
  z.strictObject({ schemaVersion: version, state: z.literal("unavailable"), reportId: idSchema, reason: shortText }),
]);
export const publicationRequestSchema = z.strictObject({
  schemaVersion: version, threadId: idSchema, runId: idSchema, expectedGeneration: count,
  expectedWorkerId: idSchema.nullable(), expectedCaptureId: idSchema,
  report: reportSchema,
}).refine((request) => request.threadId === request.report.threadId && request.runId === request.report.runId &&
  request.expectedGeneration === request.report.generation && request.expectedCaptureId === request.report.comparison.capture.captureId,
{ message: "Publication identities must match the immutable report" });
export const publicationResultSchema = z.discriminatedUnion("state", [
  z.strictObject({ schemaVersion: version, state: z.literal("published"), reportId: idSchema }),
  z.strictObject({ schemaVersion: version, state: z.literal("already_published"), reportId: idSchema }),
  z.strictObject({ schemaVersion: version, state: z.literal("rejected"), error: reviewErrorSchema }),
]);
export const transitionRequestSchema = z.strictObject({
  schemaVersion: version, threadId: idSchema, runId: idSchema, expectedGeneration: count,
  expectedStates: z.array(runStateSchema).min(1).max(runStateSchema.options.length),
  nextState: runStateSchema, at: timestampSchema, failure: reviewErrorSchema.nullable(),
});
export const transitionResultSchema = z.discriminatedUnion("state", [
  z.strictObject({ schemaVersion: version, state: z.literal("applied"), run: runSchema }),
  z.strictObject({ schemaVersion: version, state: z.literal("rejected"), error: reviewErrorSchema }),
]);
export const invalidationSchema = z.strictObject({ schemaVersion: version, threadId: idSchema, runId: idSchema });

// Native revisions remain opaque strings. They are never content digests or captured revisions.
export const nativeRevisionSchema = boundedText(16 * 1024).min(1);
export const nativeTargetSchema = z.strictObject({ type: z.literal("all"), mergeBaseBranch: qualifiedRefSchema });
export const nativeMappingSchema = z.discriminatedUnion("state", [
  z.strictObject({ schemaVersion: version, state: z.literal("verified"), pathId: pathIdSchema,
    repositoryRoot: rootPathSchema, nativePath: relativePathSchema, nativeRevision: nativeRevisionSchema,
    capturedRevision: capturedRevisionSchema, target: nativeTargetSchema, viewed: z.boolean() }),
  z.strictObject({ schemaVersion: version, state: z.literal("unavailable"), pathId: pathIdSchema, reason: shortText }),
]);
export const viewedOutcomeSchema = z.discriminatedUnion("state", [
  z.strictObject({ pathId: pathIdSchema, state: z.literal("success"), viewed: z.boolean() }),
  z.strictObject({ pathId: pathIdSchema, state: z.literal("failed"), error: reviewErrorSchema }),
  z.strictObject({ pathId: pathIdSchema, state: z.literal("stale_skip"), reason: shortText }),
  z.strictObject({ pathId: pathIdSchema, state: z.literal("unavailable"), reason: shortText }),
]);
export const viewedResultSchema = z.strictObject({
  schemaVersion: version, outcomes: z.array(viewedOutcomeSchema).max(LIMITS.manifestEntries),
  refreshed: z.boolean(), mappings: z.array(nativeMappingSchema).max(LIMITS.manifestEntries),
});
const threadInput = { schemaVersion: version, threadId: idSchema };
const runInput = { ...threadInput, runId: idSchema };
const reportInput = { ...threadInput, reportId: idSchema };
export const preparedReviewSchema = z.strictObject({ schemaVersion: version, runId: idSchema, existing: z.boolean() });
export const deleteResultSchema = z.strictObject({ schemaVersion: version, reportId: idSchema, deletedAt: timestampSchema });
export const rpcContract = defineRpcContract({
  startReview: { input: panelLaunchSchema, output: outcomeSchema(runViewSchema) },
  panelOptions: { input: z.strictObject({ schemaVersion: version, projectId: idSchema, hostId: idSchema.optional() }),
    output: outcomeSchema(z.strictObject({
      schemaVersion: version, projectId: idSchema, hostId: idSchema, sourcePath: rootPathSchema,
      branches: z.array(branchChoiceSchema).max(LIMITS.manifestEntries), branchesTruncated: z.boolean(),
      currentBranch: qualifiedRefSchema.nullable(), headCommit: commitIdSchema.nullable(), execution: executionSchema.nullable(),
      workspaces: z.array(z.strictObject({ value: z.enum(["checkout", "worktree"]), label: shortText,
        available: z.boolean(), reason: shortText.nullable() })).length(2),
    })) },
  getPanelReview: { input: z.strictObject({ schemaVersion: version, panelId: panelIdSchema }),
    output: outcomeSchema(z.strictObject({ run: runViewSchema.nullable(), settings: panelLaunchSchema.nullable() })) },
  prepareReview: { input: z.strictObject(threadInput), output: outcomeSchema(preparedReviewSchema) },
  inspectSelection: { input: z.strictObject({ ...runInput, repositoryId: idSchema, selectedRef: qualifiedRefSchema }), output: inspectSelectionResultSchema },
  getRun: { input: z.strictObject(runInput), output: outcomeSchema(runViewSchema) },
  getReport: { input: z.strictObject(reportInput), output: outcomeSchema(reportLookupSchema) },
  cancelReview: { input: z.strictObject(runInput), output: outcomeSchema(runViewSchema) },
  rerunReview: { input: z.strictObject({ ...threadInput, priorRunId: idSchema }), output: outcomeSchema(preparedReviewSchema) },
  getEvidence: { input: z.strictObject({ ...reportInput, evidenceId: idSchema }), output: outcomeSchema(evidencePreviewSchema) },
  getViewedMappings: { input: z.strictObject(reportInput), output: outcomeSchema(z.strictObject({
    schemaVersion: version, mappings: z.array(nativeMappingSchema).max(LIMITS.manifestEntries),
  })) },
  markFilesViewed: { input: z.strictObject({ ...reportInput, pathIds: z.array(pathIdSchema).min(1).max(LIMITS.manifestEntries) }), output: outcomeSchema(viewedResultSchema) },
  clearFilesViewed: { input: z.strictObject({ ...reportInput, pathIds: z.array(pathIdSchema).min(1).max(LIMITS.manifestEntries) }), output: outcomeSchema(viewedResultSchema) },
  deleteReport: { input: z.strictObject({ ...reportInput, confirmed: z.literal(true) }), output: outcomeSchema(deleteResultSchema) },
});
export const hostContract = defineRpcContract({
  inspectRepository: { input: z.strictObject({ schemaVersion: version, rootPath: rootPathSchema }), output: preparationOutcomeSchema(repositoryInspectionSchema) },
  inspectComparison: { input: z.strictObject({ schemaVersion: version, rootPath: rootPathSchema, selectedRef: qualifiedRefSchema }), output: inspectComparisonResultSchema },
  captureComparison: { input: z.strictObject({ schemaVersion: version, rootPath: rootPathSchema, selectedRef: qualifiedRefSchema,
    limits: collectionLimitsSchema, expectedMetadata: comparisonMetadataSchema }).refine((input) =>
      input.selectedRef === input.expectedMetadata.selectedRef, { message: "Capture target must match consented metadata" }),
    output: outcomeSchema(captureSchema) },
  readCapture: { input: z.strictObject({ schemaVersion: version, captureId: idSchema, itemIds: z.array(idSchema).max(LIMITS.initialFiles * 3) }),
    output: outcomeSchema(z.strictObject({ schemaVersion: version, captureId: idSchema, items: textItemsSchema })) },
  validateCapture: { input: z.strictObject({ schemaVersion: version, captureId: idSchema }), output: outcomeSchema(captureValidationSchema) },
  validateEvidence: { input: boundedJson(z.strictObject({ schemaVersion: version, captureId: idSchema,
    references: z.array(evidenceRequestSchema).max(1000) }), LIMITS.reportBytes),
    output: outcomeSchema(z.strictObject({ schemaVersion: version, results: z.array(evidenceValidationSchema).max(1000) })) },
  readEvidence: { input: z.strictObject({ schemaVersion: version, rootPath: rootPathSchema,
    comparison: comparisonMetadataSchema, evidence: evidenceMetadataSchema }),
    output: outcomeSchema(evidencePreviewSchema) },
  releaseCapture: { input: z.strictObject({ schemaVersion: version, captureId: idSchema }),
    output: outcomeSchema(z.strictObject({ schemaVersion: version, released: z.boolean() })) },
});
export const reportRequirementsSchema = z.strictObject({
  schemaVersion: version, maxReportBytes: z.literal(LIMITS.reportBytes),
  requirePrimaryClassification: z.literal(true), requireValidatedReferences: z.literal(true),
  investigationGuidance: z.strictObject({ additionalFiles: z.literal(LIMITS.investigationFiles),
    textBytes: z.literal(LIMITS.investigationTextBytes), milliseconds: z.literal(LIMITS.investigationMilliseconds), enforced: z.literal(false) }),
});
export const reviewContextSchema = z.strictObject({
  schemaVersion: version, runId: idSchema, comparison: comparisonIdentitySchema,
  execution: executionSchema, items: textItemsSchema, requirements: reportRequirementsSchema,
});
export const handReviewContextInputSchema = z.strictObject({ schemaVersion: version, runId: idSchema });
export const handReviewContextOutputSchema = outcomeSchema(reviewContextSchema);
export const handReviewSubmitInputSchema = boundedJson(z.strictObject({
  schemaVersion: version, runId: idSchema, captureId: idSchema, proposal: reportProposalSchema,
}), LIMITS.reportBytes);
export const handReviewSubmitOutputSchema = outcomeSchema(candidateValidationSchema);
export const agentToolContract = {
  hand_review_context: { input: handReviewContextInputSchema, output: handReviewContextOutputSchema },
  hand_review_submit: { input: handReviewSubmitInputSchema, output: handReviewSubmitOutputSchema },
} as const;
export const workerMetadataSchema = z.strictObject({
  schemaVersion: version, runId: idSchema, invokingThreadId: idSchema, generation: count,
});
export const analysisPreparationSchema = z.strictObject({
  schemaVersion: version, runId: idSchema, threadId: idSchema, generation: count,
  projectId: idSchema, environmentId: idSchema, hostId: idSchema,
  repositoryRoot: rootPathSchema, execution: executionSchema,
  ownerKind: z.enum(["thread", "panel"]).optional(),
});

export type ReviewError = z.infer<typeof reviewErrorSchema>;
export type PreparationError = z.infer<typeof preparationErrorSchema>;
export type ComparisonMetadata = z.infer<typeof comparisonMetadataSchema>;
export type RepositoryInspection = z.infer<typeof repositoryInspectionSchema>;
export type RepositoryChoice = z.infer<typeof repositoryChoiceSchema>;
export type ExecutionSettings = z.infer<typeof executionSchema>;
export type PanelLaunch = z.infer<typeof panelLaunchSchema>;
export type CollectionLimits = z.infer<typeof collectionLimitsSchema>;
export type ConsentView = z.infer<typeof consentViewSchema>;
export type ConsentBinding = z.infer<typeof consentBindingSchema>;
export type PreflightRecord = z.infer<typeof preflightRecordSchema>;
export type ConsentRecord = z.infer<typeof consentRecordSchema>;
export type ConsentSubmission = z.infer<typeof consentSubmissionSchema>;
export type SelectionInteraction = z.infer<typeof selectionInteractionSchema>;
export type CapturedRevision = z.infer<typeof capturedRevisionSchema>;
export type CapturedFile = z.infer<typeof capturedFileSchema>;
export type Manifest = z.infer<typeof manifestSchema>;
export type TextItem = z.infer<typeof textItemSchema>;
export type Capture = z.infer<typeof captureSchema>;
export type CaptureSummary = z.infer<typeof captureSummarySchema>;
export type ReportComparison = z.infer<typeof reportComparisonSchema>;
export type ComparisonIdentity = z.infer<typeof comparisonIdentitySchema>;
export type CaptureValidation = z.infer<typeof captureValidationSchema>;
export type EvidenceRequest = z.infer<typeof evidenceRequestSchema>;
export type EvidenceMetadata = z.infer<typeof evidenceMetadataSchema>;
export type EvidenceValidation = z.infer<typeof evidenceValidationSchema>;
export type EvidencePreview = z.infer<typeof evidencePreviewSchema>;
export type SourceReference = z.infer<typeof sourceReferenceSchema>;
export type ReviewGroup = z.infer<typeof groupSchema>;
export type ReportProposal = z.infer<typeof reportProposalSchema>;
export type Coverage = z.infer<typeof coverageSchema>;
export type ReviewReport = z.infer<typeof reportSchema>;
export type CandidateValidation = z.infer<typeof candidateValidationSchema>;
export type RunState = z.infer<typeof runStateSchema>;
export type Run = z.infer<typeof runSchema>;
export type RunView = z.infer<typeof runViewSchema>;
export type ReportLookup = z.infer<typeof reportLookupSchema>;
export type PublicationRequest = z.infer<typeof publicationRequestSchema>;
export type PublicationResult = z.infer<typeof publicationResultSchema>;
export type TransitionRequest = z.infer<typeof transitionRequestSchema>;
export type TransitionResult = z.infer<typeof transitionResultSchema>;
export type NativeMapping = z.infer<typeof nativeMappingSchema>;
export type ViewedResult = z.infer<typeof viewedResultSchema>;
export type ReviewContext = z.infer<typeof reviewContextSchema>;
export type AnalysisPreparation = z.infer<typeof analysisPreparationSchema>;
export type Outcome<T> = { schemaVersion: 1; status: "ok"; value: T } |
  { schemaVersion: 1; status: "error"; error: ReviewError };
export type PreparationOutcome<T> = { schemaVersion: 1; status: "ok"; value: T } |
  { schemaVersion: 1; status: "error"; error: PreparationError };
export type BoundaryInput<C, K extends keyof C> = C[K] extends { input: infer S extends z.ZodType } ? z.infer<S> : never;
export type BoundaryOutput<C, K extends keyof C> = C[K] extends { output: infer S extends z.ZodType } ? z.infer<S> : never;
export type HostInput<K extends keyof typeof hostContract> = BoundaryInput<typeof hostContract, K>;
export type HostOutput<K extends keyof typeof hostContract> = BoundaryOutput<typeof hostContract, K>;
export type RpcInput<K extends keyof typeof rpcContract> = BoundaryInput<typeof rpcContract, K>;
export type RpcOutput<K extends keyof typeof rpcContract> = BoundaryOutput<typeof rpcContract, K>;

// Declaration-only module handoffs. Implementations stay in their assigned modules.
export interface HostCallOptions { readonly hostId: string; readonly signal: AbortSignal }
export interface Collector {
  inspectRepository(input: HostInput<"inspectRepository">, options: HostCallOptions): Promise<HostOutput<"inspectRepository">>;
  inspectComparison(input: HostInput<"inspectComparison">, options: HostCallOptions): Promise<HostOutput<"inspectComparison">>;
  captureComparison(input: HostInput<"captureComparison">, options: HostCallOptions): Promise<HostOutput<"captureComparison">>;
  readCapture(input: HostInput<"readCapture">, options: HostCallOptions): Promise<HostOutput<"readCapture">>;
  validateCapture(input: HostInput<"validateCapture">, options: HostCallOptions): Promise<HostOutput<"validateCapture">>;
  readEvidence(input: HostInput<"readEvidence">, options: HostCallOptions): Promise<HostOutput<"readEvidence">>;
  validateEvidence(input: HostInput<"validateEvidence">, options: HostCallOptions): Promise<HostOutput<"validateEvidence">>;
  releaseCapture(input: HostInput<"releaseCapture">, options: HostCallOptions): Promise<HostOutput<"releaseCapture">>;
}
export interface ReportValidationContext {
  readonly comparison: ComparisonIdentity;
  readonly items: readonly TextItem[];
  readonly evidence: readonly EvidenceMetadata[];
}
export interface ReportRules {
  validateCandidate(proposal: unknown, context: ReportValidationContext): CandidateValidation;
  calculateCoverage(proposal: ReportProposal, context: ReportValidationContext): Coverage;
}
export interface CreateRunRequest {
  readonly schemaVersion: 1;
  readonly runId: string;
  readonly threadId: string;
  readonly projectId: string;
  readonly environmentId: string;
  readonly hostId: string;
  readonly repositories: readonly RepositoryChoice[];
  readonly selection: Run["selection"];
  readonly panel?: { readonly settings: PanelLaunch };
  readonly at: number;
}
export interface OwnedRunRequest {
  readonly threadId: string;
  readonly runId: string;
  readonly expectedGeneration: number;
}
export interface ReviewStore {
  // createPrepared atomically allocates a generation, or returns the current nonterminal run.
  createPrepared(input: CreateRunRequest): { readonly run: Run; readonly existing: boolean };
  getRun(threadId: string, runId: string): Run | null;
  getCurrentRun(threadId: string): Run | null;
  savePreflight(input: OwnedRunRequest, preflight: PreflightRecord): Outcome<Run>;
  invalidatePreflight(input: OwnedRunRequest, at: number): Outcome<Run>;
  saveConsent(input: OwnedRunRequest, consent: ConsentRecord): Outcome<Run>;
  bindCapture(input: OwnedRunRequest, comparison: ComparisonIdentity, configurationFingerprint: string, at: number): Outcome<Run>;
  bindWorker(input: OwnedRunRequest, workerId: string, at: number): Outcome<Run>;
  setWorkerState(input: OwnedRunRequest, state: Run["workerState"], at: number): Outcome<Run>;
  transition(input: TransitionRequest): TransitionResult;
  saveCandidate(input: OwnedRunRequest, workerId: string, captureId: string, proposal: ReportProposal): Outcome<ReportProposal>;
  getCandidate(threadId: string, runId: string): ReportProposal | null;
  publish(input: PublicationRequest): PublicationResult;
  getReport(threadId: string, reportId: string): ReportLookup;
  getEvidence(threadId: string, reportId: string, evidenceId: string): EvidenceMetadata | null;
  deleteReport(threadId: string, reportId: string, at: number): Outcome<z.infer<typeof deleteResultSchema>>;
  deleteThread(threadId: string): void;
  listNonterminalRuns(): readonly Run[];
  listOwnedWorkers(): readonly { readonly runId: string; readonly threadId: string; readonly workerId: string; readonly state: Run["workerState"] }[];
  pruneFailedRuns(now: number): number;
  dispose(): void;
}
// SDK 0.6.216 does not export its direct spawn-argument declaration.
export type AnalysisThreadSpawnArgs = Parameters<BbPluginApi["sdk"]["threads"]["spawn"]>[0];
export interface AnalysisAdapter {
  resolveExecution(threadId: string, signal: AbortSignal): Promise<PreparationOutcome<ExecutionSettings>>;
  buildInstructions(preparation: AnalysisPreparation): string;
  buildSpawnArgs(preparation: AnalysisPreparation): AnalysisThreadSpawnArgs;
  configure(preparation: AnalysisPreparation): PluginAgentConfiguration;
  spawn(preparation: AnalysisPreparation, signal: AbortSignal): Promise<Outcome<{ readonly workerId: string }>>;
  verifyExecution(workerId: string, binding: ConsentBinding, signal: AbortSignal): Promise<PreparationOutcome<ExecutionSettings>>;
  stopAndArchive(workerId: string, signal: AbortSignal): Promise<Outcome<{ readonly confirmedStopped: boolean }>>;
  buildFollowUp(report: ReviewReport, groupId: string): string;
}
export interface ComparisonAdapter {
  mappings(comparison: ComparisonIdentity, signal: AbortSignal): Promise<Outcome<readonly NativeMapping[]>>;
  markFilesViewed(report: ReviewReport, comparison: ComparisonIdentity, pathIds: readonly string[], signal: AbortSignal): Promise<Outcome<ViewedResult>>;
  clearFilesViewed(report: ReviewReport, comparison: ComparisonIdentity, pathIds: readonly string[], signal: AbortSignal): Promise<Outcome<ViewedResult>>;
  getEvidence(report: ReviewReport, evidence: EvidenceMetadata, signal: AbortSignal): Promise<Outcome<EvidencePreview>>;
}
export type PluginDatabase = Database.Database;
export type StoreStorage = Pick<BbPluginApi["storage"], "database" | "migrate">;
export interface StoreFactory { (storage: StoreStorage): ReviewStore }
export interface AnalysisFactory { (bb: BbPluginApi): AnalysisAdapter }
export interface ComparisonFactory { (bb: BbPluginApi, collector: Collector): ComparisonAdapter }
