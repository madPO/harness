import { createHash } from "node:crypto";
import {
  LIMITS, comparisonIdentitySchema, textItemsSchema, evidenceMetadataSchema,
  reportProposalSchema, coverageSchema, serializedBytes,
  type CandidateValidation, type Coverage, type EvidenceMetadata, type EvidenceRequest,
  type ReportRules,
} from "./contract";

type Issue = Extract<CandidateValidation, { state: "invalid" }>["issues"][number];
const sameReference = (a: EvidenceRequest, b: EvidenceRequest): boolean =>
  a.evidenceId === b.evidenceId && a.path === b.path && a.side === b.side && a.digest === b.digest &&
  a.range.start === b.range.start && a.range.end === b.range.end && a.role === b.role &&
  a.relationship.kind === b.relationship.kind && (a.relationship.kind === "changed"
    ? b.relationship.kind === "changed" && a.relationship.pathId === b.relationship.pathId
    : b.relationship.kind === "unchanged" && a.relationship.captureId === b.relationship.captureId);

export const calculateCoverage: ReportRules["calculateCoverage"] = (proposal, context) => {
  const files = context.comparison.capture.manifest.files;
  const supplied = new Set(context.items.map((item) => item.pathId));
  const omissions = new Map<Coverage["omissions"][number]["reason"], number>();
  let omittedFiles = 0;
  for (const file of files) {
    const reasons = new Set(file.omissionReasons);
    for (const side of [file.revision.base, file.revision.final]) {
      if (side.content.state === "omitted") reasons.add(side.content.reason);
      if (side.content.state === "unavailable") reasons.add("unavailable");
    }
    if (reasons.size > 0) omittedFiles++;
    for (const reason of reasons) omissions.set(reason, (omissions.get(reason) ?? 0) + 1);
  }
  return coverageSchema.parse({
    schemaVersion: 1, collectionCompleteness: context.comparison.capture.manifest.completeness,
    collectedMetadataFiles: files.length, suppliedTextFiles: supplied.size,
    suppliedTextBytes: context.items.reduce((sum, item) => sum + item.byteLength, 0),
    analyzedPathIds: proposal.analyzedPathIds, metadataOnlyFiles: files.length - supplied.size,
    omittedFiles, omissions: [...omissions].sort(([a], [b]) => a.localeCompare(b)).map(([reason, count]) => ({ reason, files: count })),
    remainingCount: context.comparison.capture.manifest.remainingCount,
    investigation: proposal.investigation,
  });
};

export const validateCandidate: ReportRules["validateCandidate"] = (input, context) => {
  const issues: Issue[] = [];
  const add = (code: Issue["code"], path: string, message: string) => {
    if (issues.length < 1000) issues.push({ code, path: path.slice(0, 250), message });
  };
  let bytes: number;
  try { bytes = serializedBytes(input); }
  catch { return { schemaVersion: 1, state: "invalid", issues: [{ code: "malformed_report", path: "", message: "Report must contain serializable JSON." }] }; }
  if (bytes > LIMITS.reportBytes) return {
    schemaVersion: 1, state: "invalid", issues: [{ code: "oversized_report", path: "", message: "Report exceeds the serialized UTF-8 budget." }],
  };
  const parsed = reportProposalSchema.safeParse(input);
  if (!parsed.success) return {
    schemaVersion: 1, state: "invalid", issues: parsed.error.issues.slice(0, 1000).map((issue) => ({
      code: "malformed_report", path: issue.path.join(".").slice(0, 250), message: issue.message.slice(0, 250),
    })),
  };
  const proposal = parsed.data;
  const capture = comparisonIdentitySchema.safeParse(context.comparison);
  const items = textItemsSchema.safeParse(context.items);
  const evidence = evidenceMetadataSchema.array().max(1000).safeParse(context.evidence);
  if (!capture.success || !items.success || !evidence.success) return {
    schemaVersion: 1, state: "invalid", issues: [{ code: "invalid_coverage", path: "context", message: "Capture, supplied text, or registered evidence is malformed." }],
  };
  const files = new Map(capture.data.capture.manifest.files.map((file) => [file.pathId, file]));
  if (capture.data.capture.manifest.files.length > capture.data.capture.limits.manifestEntries ||
    serializedBytes(capture.data.capture.manifest) > capture.data.capture.limits.manifestBytes) {
    add("invalid_coverage", "context.comparison", "Captured metadata exceeds its declared collection limits.");
  }
  const changedPaths = new Set<string>();
  const primaryPaths = new Set<string>();
  const admittedItems = new Set<string>();
  for (const file of files.values()) {
    if (primaryPaths.has(file.path)) add("invalid_coverage", "context.comparison", "Captured paths must be unique.");
    primaryPaths.add(file.path);
    for (const path of [file.revision.oldPath, file.revision.newPath]) if (path !== null) changedPaths.add(path);
    if (createHash("sha256").update(JSON.stringify(file.revision)).digest("hex") !== file.revisionFingerprint) {
      add("revision_mismatch", "context.comparison", "Captured revision fingerprint does not match its immutable metadata.");
    }
    for (const itemId of file.textItemIds) {
      if (admittedItems.has(itemId)) add("invalid_coverage", "context.comparison", "Admitted text identifiers must be unique across the manifest.");
      admittedItems.add(itemId);
    }
  }
  const primary = new Set<string>();
  const ids = new Set<string>();
  const unique = (id: string, path: string) => {
    if (ids.has(id)) add("duplicate_id", path, "Report identifiers must be unique.");
    ids.add(id);
  };
  const membership = (pathId: string, path: string) => {
    if (!files.has(pathId)) add("unknown_path", path, "Primary membership names an uncaptured path.");
    if (primary.has(pathId)) add("duplicate_membership", path, "Each changed file needs exactly one primary classification.");
    primary.add(pathId);
  };
  for (const [index, group] of proposal.groups.entries()) {
    unique(group.id, `groups.${index}.id`);
    for (const member of group.files) membership(member.pathId, `groups.${index}.files`);
    const cross = new Set<string>();
    for (const pathId of group.crossReferences) {
      if (!files.has(pathId)) add("unknown_path", `groups.${index}.crossReferences`, "Cross-reference names an uncaptured path.");
      if (cross.has(pathId)) add("duplicate_id", `groups.${index}.crossReferences`, "Cross-references must be unique within a group.");
      cross.add(pathId);
    }
    for (const question of group.questions) unique(question.id, `groups.${index}.questions`);
    for (const influence of group.influence) unique(influence.id, `groups.${index}.influence`);
  }
  for (const member of proposal.unclassified.files) membership(member.pathId, "unclassified.files");
  for (const file of files.values()) if (!primary.has(file.pathId)) add("missing_classification", file.pathId, "Captured file has no primary classification.");

  const supplied = new Set<string>();
  const sourceLines = new Map<string, number>();
  const returnedItems = new Set<string>();
  for (const item of items.data) {
    const file = files.get(item.pathId);
    returnedItems.add(item.itemId);
    const expectedPath = item.side === "base" ? file?.revision.oldPath : item.side === "final" ? file?.revision.newPath : file?.path;
    if (!file || !file.textItemIds.includes(item.itemId) || item.path !== expectedPath || file.binary ||
      [file.revision.base, file.revision.final].some((side) => side.mode === "160000") ||
      createHash("sha256").update(item.text).digest("hex") !== item.digest ||
      item.lineCount !== (item.text === "" ? 0 : item.text.split("\n").length - (item.text.endsWith("\n") ? 1 : 0))) {
      add("invalid_coverage", "context.items", "Supplied text does not match the capture's admitted item metadata.");
      continue;
    }
    if (item.kind === "source") {
      const side = item.side === "base" ? file.revision.base : file.revision.final;
      if (side.content.state !== "present" || side.content.digest !== item.digest || side.content.byteLength !== item.byteLength) {
        add("revision_mismatch", "context.items", "Source text does not match its captured side.");
        continue;
      }
    }
    supplied.add(item.pathId);
    if (item.kind === "source") sourceLines.set(`${item.pathId}:${item.side}`, item.lineCount);
  }
  if (returnedItems.size !== admittedItems.size || [...admittedItems].some((id) => !returnedItems.has(id))) {
    add("invalid_coverage", "context.items", "Coverage requires every admitted capture text item, not a partial read.");
  }
  if (items.data.length > 0 && (items.data.some((item) => item.byteLength > context.comparison.capture.limits.textItemBytes) ||
    items.data.reduce((bytes, item) => bytes + item.byteLength, 0) > context.comparison.capture.limits.initialTextBytes ||
    supplied.size > context.comparison.capture.limits.initialFiles)) {
    add("invalid_coverage", "context.items", "Supplied text exceeds the capture's collection limits.");
  }
  const analyzed = new Set<string>();
  for (const pathId of proposal.analyzedPathIds) {
    const file = files.get(pathId);
    if (analyzed.has(pathId)) add("duplicate_id", "analyzedPathIds", "Analyzed paths must be unique.");
    analyzed.add(pathId);
    if (!file) add("unknown_path", "analyzedPathIds", "Analyzed material names an uncaptured path.");
    else if (!supplied.has(pathId) || file.binary || file.omissionReasons.length > 0 ||
      [file.revision.base, file.revision.final].some((side) => side.content.state === "omitted" || side.content.state === "unavailable" || side.mode === "160000")) {
      add("invalid_coverage", "analyzedPathIds", "Metadata-only, omitted, or unavailable files cannot count as analyzed text.");
    }
  }
  const registered = new Map<string, EvidenceMetadata>();
  for (const entry of evidence.data) {
    if (registered.has(entry.evidenceId)) add("duplicate_id", "context.evidence", "Registered evidence identifiers must be unique.");
    registered.set(entry.evidenceId, entry);
  }
  const requests = new Map<string, EvidenceRequest>();
  const checkEvidence = (reference: EvidenceRequest, path: string, cited: boolean) => {
    const entry = registered.get(reference.evidenceId);
    if (!entry || !sameReference(reference, entry) || entry.captureId !== context.comparison.capture.captureId) {
      add("invalid_reference", path, "Evidence must match registered capture, path, side, digest, role, and inclusive range.");
      return;
    }
    if (cited && entry.validation !== "validated") add("unavailable_evidence", path, "Unavailable evidence cannot support a source citation.");
    if (reference.relationship.kind === "changed") {
      const file = files.get(reference.relationship.pathId);
      const side = file?.revision[reference.side];
      const expectedPath = reference.side === "base" ? file?.revision.oldPath : file?.revision.newPath;
      const lineCount = sourceLines.get(`${reference.relationship.pathId}:${reference.side}`);
      if (entry.validation === "validated" && lineCount !== undefined &&
        (entry.lineCount !== lineCount || reference.range.end > lineCount)) {
        add("invalid_reference", path, "Source ranges and line counts must match the admitted captured text.");
      }
      if (!file || file.binary || !side || side.mode === "160000" || reference.path !== expectedPath ||
        side.mode !== entry.mode || side.content.state === "absent" || side.content.state === "unavailable" ||
        side.content.digest !== reference.digest || (entry.validation === "validated" && side.content.byteLength !== entry.byteLength)) {
        add("revision_mismatch", path, "Changed-code evidence must bind to its captured path, mode, size, and side digest.");
      }
    } else if (reference.relationship.captureId !== context.comparison.capture.captureId ||
      changedPaths.has(reference.path)) {
      add("invalid_reference", path, "Unchanged-code evidence must belong to this capture and must not name changed material.");
    }
    if (entry.validation === "validated" && entry.mode === "160000") {
      add("invalid_reference", path, "Submodule metadata cannot support source line references.");
    }
  };
  for (const request of proposal.evidenceRequests) {
    if (requests.has(request.evidenceId)) add("duplicate_id", "evidenceRequests", "Evidence request identifiers must be unique.");
    requests.set(request.evidenceId, request);
    checkEvidence(request, "evidenceRequests", false);
  }
  for (const group of proposal.groups) for (const section of [...group.questions, ...group.influence]) {
    for (const reference of section.references) {
      const request = requests.get(reference.evidenceId);
      if (!request || !sameReference(request, reference)) add("invalid_reference", "references", "Every citation must match a declared evidence request exactly.");
      checkEvidence(reference, "references", true);
    }
  }
  const investigation = proposal.investigation;
  if (investigation.completeness === "complete" && (investigation.limitsReached.length > 0 || investigation.unfinishedWork.length > 0 ||
    investigation.additionalFilesRead === null || investigation.additionalTextBytes === null || investigation.elapsedMilliseconds === null)) {
    add("invalid_coverage", "investigation", "Complete investigation cannot contain unknown measurements, reached limits, or unfinished work.");
  }
  if (investigation.completeness === "not_performed" && (
    (investigation.additionalFilesRead ?? 0) > 0 || (investigation.additionalTextBytes ?? 0) > 0 ||
    proposal.groups.some((group) => group.influence.length > 0) || proposal.evidenceRequests.some((request) => request.relationship.kind === "unchanged"))) {
    add("invalid_coverage", "investigation", "Investigation evidence or measured reads cannot be labeled not performed.");
  }
  if (issues.length > 0) return { schemaVersion: 1, state: "invalid", issues };
  return { schemaVersion: 1, state: "valid", proposal, coverage: calculateCoverage(proposal, context) };
};
