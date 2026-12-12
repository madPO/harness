import { createHash } from "node:crypto";
import { z } from "zod";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  LIMITS, boundedJson, boundedText, captureSummarySchema, capturedRevisionSchema, evidenceMetadataSchema, evidencePreviewSchema,
  idSchema, nativeTargetSchema, pathIdSchema, rootPathSchema,
} from "./contract.js";
import type {
  CapturedFile, Collector, ComparisonFactory, ComparisonIdentity, ComparisonMetadata, EvidenceMetadata,
  EvidencePreview, HostOutput, NativeMapping, Outcome, ReviewError, ReviewReport, ViewedResult,
} from "./contract.js";

export interface DiscoveredRepository {
  label: string;
  rootPath: string;
  source: "main" | "folder" | "discovered";
}

// The exercised bb--git wire variants, observed on BB 0.51.0. Keep version-specific details here.
const nativeFailure = z.strictObject({
  outcome: z.literal("unavailable"), failure: z.strictObject({
    code: z.enum(["path_not_found", "not_git_repo", "workspace_type_mismatch", "permission_denied", "unknown_environment", "unknown"]),
    workspacePath: z.string().min(1), message: z.string().min(1),
  }),
});
const notApplicable = z.strictObject({ outcome: z.literal("not_applicable"), reason: z.literal("non_git_environment"), message: z.string().min(1) });
const repositoriesSchema = boundedJson(z.strictObject({
  repos: z.array(z.strictObject({
    label: boundedText(1024), rootPath: rootPathSchema, source: z.enum(["main", "folder", "discovered"]),
  })).max(LIMITS.manifestEntries),
}), LIMITS.manifestBytes);
const nativeFile = z.strictObject({
  path: z.string(), previousPath: z.string().nullable(),
  changeKind: z.enum(["added", "modified", "deleted", "renamed", "copied", "type_changed"]),
  additions: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  deletions: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), binary: z.boolean(),
  origin: z.enum(["tracked", "untracked"]), loadMode: z.enum(["auto", "on_demand", "too_large"]), revision: z.string().min(1),
});
const patch = z.strictObject({ path: z.string(), patch: z.string(), truncated: z.boolean() });
const filesSchema = boundedJson(z.union([
  z.strictObject({ outcome: z.literal("available"), files: z.array(nativeFile), truncated: z.boolean(),
    shortstat: z.string(), mergeBaseRef: z.string().nullable(), initialPatches: z.array(patch),
    repos: z.array(z.strictObject({ label: z.string(), rootPath: z.string().min(1), source: z.enum(["main", "folder", "discovered"]), error: z.string().nullable() })),
  }), notApplicable, nativeFailure,
]), 8 * 1024 * 1024);
const sideSchema = z.union([
  z.strictObject({ outcome: z.literal("available"), file: z.strictObject({
    path: z.string(), content: z.string(), contentEncoding: z.enum(["base64", "utf8"]), mimeType: z.string().optional(),
    sizeBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  }) }),
  z.strictObject({ outcome: z.literal("unavailable"), code: z.enum(["ENOENT", "invalid_path", "file_too_large"]), message: z.string() }),
]);
const viewedSchema = z.strictObject({ files: z.array(z.strictObject({ path: z.string().min(1), revision: z.string().min(1) })) });
const mutationSchema = z.strictObject({ ok: z.literal(true) });
type NativeFile = z.infer<typeof nativeFile>;
type Files = Extract<z.infer<typeof filesSchema>, { outcome: "available" }>;
type SnapshotIndex = {
  files: Map<string, NativeFile | null>;
  associations: Map<string, number>;
  patches: Map<string, z.infer<typeof patch> | null>;
};
type NativeInput = Record<string, string | boolean | string[] | { type: "all"; mergeBaseBranch: string } |
  { target: "all"; mergeBaseRef: string; path: string; side: "old" | "new" }>;
type Inspection = { mappings: NativeMapping[]; refreshed: boolean };
class Failure extends Error {
  constructor(readonly code: ReviewError["code"], message: string) { super(message); }
}
const ok = <T>(value: T): Outcome<T> => ({ schemaVersion: 1, status: "ok", value });
const error = (code: ReviewError["code"], message: string): ReviewError => ({ schemaVersion: 1, code, message, retryable: false });
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const sameMetadata = (a: ComparisonMetadata, b: ComparisonMetadata) =>
  a.repositoryRoot === b.repositoryRoot && a.selectedRef === b.selectedRef && a.targetCommit === b.targetCommit &&
  a.headCommit === b.headCommit && a.mergeBaseCommit === b.mergeBaseCommit;
function check(signal: AbortSignal) { if (signal.aborted) throw new Failure("canceled", "Viewed action canceled"); }
function unavailable(pathId: string, reason: string): NativeMapping { return { schemaVersion: 1, state: "unavailable", pathId, reason }; }
function failed(errorValue: unknown): Outcome<never> {
  return { schemaVersion: 1, status: "error", error: error(
    errorValue instanceof Failure ? errorValue.code : "native_unavailable",
    errorValue instanceof Failure ? errorValue.message : "Native Git is unavailable for this comparison",
  ) };
}
export async function discoverRepositories(
  bb: BbPluginApi, environmentId: string, signal: AbortSignal,
): Promise<Outcome<readonly DiscoveredRepository[]>> {
  try {
    if (signal.aborted) throw new Failure("canceled", "Repository discovery canceled");
    const environment = idSchema.safeParse(environmentId);
    if (!environment.success) throw new Failure("invalid_selection", "Repository discovery requires a valid environment identifier");
    const response = await bb.sdk.plugins.callRpc({
      pluginId: "bb--git", method: "repos", input: { environmentId: environment.data },
      outputSchema: repositoriesSchema, signal,
    });
    if (signal.aborted) throw new Failure("canceled", "Repository discovery canceled");
    const result = repositoriesSchema.safeParse(response);
    if (!result.success) throw new Failure("native_incompatible", "Native repository discovery returned invalid or oversized metadata");
    return ok(result.data.repos);
  } catch (failureValue) {
    if (signal.aborted) return failed(new Failure("canceled", "Repository discovery canceled"));
    if (failureValue instanceof z.ZodError) {
      return failed(new Failure("native_incompatible", "Native repository discovery returned invalid or oversized metadata"));
    }
    return failed(failureValue instanceof Failure ? failureValue
      : new Failure("native_unavailable", "Native repository discovery is unavailable for this environment"));
  }
}

function snapshotProblem(snapshot: z.infer<typeof filesSchema>, comparison: ComparisonIdentity): string | null {
  if (snapshot.outcome !== "available") return "Native Git is unavailable for this comparison";
  if (snapshot.truncated) return "Native comparison is truncated; exact revision mapping is unavailable";
  if (snapshot.repos.length !== 1 || snapshot.repos[0]!.error !== null ||
    snapshot.repos[0]!.rootPath !== comparison.capture.comparison.repositoryRoot) {
    return "Native repository roots are ambiguous or differ from the captured canonical root";
  }
  if (snapshot.mergeBaseRef !== comparison.capture.comparison.mergeBaseCommit) return "Native comparison uses a different or unresolved merge base";
  return null;
}
function indexSnapshot(snapshot: Files): SnapshotIndex {
  const files = new Map<string, NativeFile | null>();
  const associations = new Map<string, number>();
  for (const file of snapshot.files) {
    files.set(file.path, files.has(file.path) ? null : file);
    associations.set(file.path, (associations.get(file.path) ?? 0) + 1);
    if (file.previousPath !== null && file.previousPath !== file.path) {
      associations.set(file.previousPath, (associations.get(file.previousPath) ?? 0) + 1);
    }
  }
  const patches = new Map<string, z.infer<typeof patch> | null>();
  for (const entry of snapshot.initialPatches) patches.set(entry.path, patches.has(entry.path) ? null : entry);
  return { files, associations, patches };
}
function matchingFile(snapshot: SnapshotIndex, captured: CapturedFile): NativeFile | null {
  const file = snapshot.files.get(captured.path);
  if (!file || snapshot.associations.get(captured.path) !== 1 ||
    (captured.previousPath !== null && snapshot.associations.get(captured.previousPath) !== 1)) return null;
  if (file.previousPath !== captured.previousPath || file.origin !== captured.origin ||
    file.changeKind !== (captured.changeKind === "mode_changed" ? "modified" : captured.changeKind)) return null;
  return file;
}
function modeProblem(snapshot: SnapshotIndex, file: NativeFile, captured: CapturedFile): string | null {
  if (file.binary || captured.binary) return "Binary content cannot establish exact native source compatibility";
  if (Buffer.byteLength(file.revision) > 1024) return "Native revision exceeds the installed Viewed mutation contract";
  for (const side of [captured.revision.base, captured.revision.final]) {
    if (side.content.state !== "absent" && (side.content.state !== "present" ||
      side.content.byteLength > LIMITS.textItemBytes || !["100644", "100755"].includes(side.mode ?? ""))) {
      return "Captured mode or complete bounded text evidence is unavailable";
    }
  }
  const nativePatch = snapshot.patches.get(file.path);
  if (!nativePatch || nativePatch.truncated || Buffer.byteLength(nativePatch.patch) > LIMITS.textItemBytes) {
    return "Native patch is missing, ambiguous, truncated, or exceeds the compatibility item bound";
  }
  const headers = nativePatch.patch.split("\n");
  const hunk = headers.findIndex((line) => line.startsWith("@@"));
  const prefix = hunk === -1 ? headers : headers.slice(0, hunk);
  if (prefix.filter((line) => line.startsWith("diff --git ")).length !== 1 ||
    headers.some((line, index) => hunk !== -1 && index > hunk && line.startsWith("diff --git "))) {
    return "Native patch does not describe one unambiguous file";
  }
  const modes: { base: string | null; final: string | null } = { base: null, final: null };
  let indexedMode: string | null = null; let addition = false; let deletion = false;
  const seen = new Set<string>();
  for (const line of prefix) {
    const mode = /^(old mode|new mode|new file mode|deleted file mode) (100644|100755|120000|160000)$/.exec(line);
    if (mode) {
      if (seen.has(mode[1]!)) return "Native patch contains ambiguous mode evidence";
      seen.add(mode[1]!);
      if (mode[1] === "old mode" || mode[1] === "deleted file mode") modes.base = mode[2]!;
      else modes.final = mode[2]!;
      addition ||= mode[1] === "new file mode"; deletion ||= mode[1] === "deleted file mode";
    } else if (line.startsWith("index ")) {
      if (seen.has("index")) return "Native patch contains ambiguous index evidence";
      seen.add("index");
      const index = /^index [0-9a-f]+\.\.[0-9a-f]+(?: (100644|100755|120000|160000))?$/.exec(line);
      if (!index) return "Native patch index evidence is unsupported";
      indexedMode = index[1] ?? null;
    } else if (/^(?:old mode|new mode|new file mode|deleted file mode)\b/.test(line)) return "Native patch mode evidence is unsupported";
  }
  if (addition && deletion) return "Native patch has contradictory side absence evidence";
  if (addition && (captured.revision.base.mode !== null || captured.changeKind !== "added" || seen.has("old mode") || seen.has("new mode"))) return "Native patch addition differs from captured side absence";
  if (deletion && (captured.revision.final.mode !== null || captured.changeKind !== "deleted" || seen.has("old mode") || seen.has("new mode"))) return "Native patch deletion differs from captured side absence";
  if (indexedMode) {
    if ((modes.base !== null && modes.base !== indexedMode) || (modes.final !== null && modes.final !== indexedMode)) return "Native patch mode evidence is contradictory";
    if (!addition) modes.base = indexedMode;
    if (!deletion) modes.final = indexedMode;
  }
  if ((captured.revision.base.mode === null) !== addition || (captured.revision.final.mode === null) !== deletion ||
    modes.base !== captured.revision.base.mode || modes.final !== captured.revision.final.mode) {
    return "Native patch does not establish both captured Git modes and absence states";
  }
  return null;
}
function assertReportComparison(report: ReviewReport, comparison: ComparisonIdentity) {
  const capture = comparison.capture;
  const summary = captureSummarySchema.parse({ schemaVersion: 1, captureId: capture.captureId, comparison: capture.comparison,
    capturedAt: capture.capturedAt, fingerprint: capture.fingerprint, manifestCompleteness: capture.manifest.completeness,
    capturedFileCount: capture.manifest.files.length, remainingCount: capture.manifest.remainingCount });
  if (report.comparison.environmentId !== comparison.environmentId || report.comparison.hostId !== comparison.hostId ||
    report.comparison.repositoryId !== comparison.repositoryId ||
    JSON.stringify(captureSummarySchema.parse(report.comparison.capture)) !== JSON.stringify(summary)) {
    throw new Failure("invalid_state", "Report does not belong to the supplied immutable comparison");
  }
}

export const createComparisonAdapter: ComparisonFactory = (bb: BbPluginApi, collector: Collector) => {
  async function rpc<T>(method: string, input: NativeInput, schema: z.ZodType<T>, signal: AbortSignal): Promise<T> {
    check(signal);
    const result = await bb.sdk.plugins.callRpc({ pluginId: "bb--git", method, input, outputSchema: schema, signal });
    check(signal); return schema.parse(result);
  }
  async function metadataMatches(comparison: ComparisonIdentity, signal: AbortSignal) {
    check(signal);
    const metadata = comparison.capture.comparison;
    const result = await collector.inspectComparison({ schemaVersion: 1, rootPath: metadata.repositoryRoot, selectedRef: metadata.selectedRef },
      { hostId: comparison.hostId, signal });
    check(signal);
    return result.status === "ok" && sameMetadata(result.value, metadata);
  }
  async function inspect(comparison: ComparisonIdentity, signal: AbortSignal, selected?: ReadonlySet<string>): Promise<Inspection> {
    const captured = comparison.capture.manifest.files.filter((file) => !selected || selected.has(file.pathId));
    const blocked = (reason: string): Inspection => ({ mappings: captured.map((file) => unavailable(file.pathId, reason)), refreshed: false });
    if (!captured.length) { check(signal); return { mappings: [], refreshed: true }; }
    const target = nativeTargetSchema.parse({ type: "all", mergeBaseBranch: comparison.capture.comparison.selectedRef });
    const input = { environmentId: comparison.environmentId, target, ignoreWhitespace: false };
    try {
      if (!await metadataMatches(comparison, signal)) return blocked("Captured comparison metadata changed or is unavailable");
      const before = await rpc("files", input, filesSchema, signal);
      const problem = snapshotProblem(before, comparison);
      if (problem || before.outcome !== "available") return blocked(problem ?? "Native comparison is unavailable");
      // fileSide's installed input accepts at most SHA-1 width, regardless of collector object-format support.
      if (!/^[0-9a-f]{40}$/.test(comparison.capture.comparison.mergeBaseCommit)) return blocked("Installed native source-side queries do not support this repository object format");
      const mappings: NativeMapping[] = [];
      const nativeById = new Map<string, NativeFile>();
      const beforeIndex = indexSnapshot(before);
      const capturedById = new Map(captured.map((file) => [file.pathId, file]));
      for (const file of captured) {
        check(signal);
        const native = matchingFile(beforeIndex, file);
        let reason = native ? modeProblem(beforeIndex, native, file) : "Native paths, kind, or repository association are missing or ambiguous";
        if (native && !reason) {
          for (const side of ["base", "final"] as const) {
            const capturedSide = file.revision[side];
            const path = (side === "base" ? file.revision.oldPath : file.revision.newPath) ?? file.path;
            const result = await rpc("fileSide", { environmentId: comparison.environmentId, query: {
              target: "all", mergeBaseRef: comparison.capture.comparison.mergeBaseCommit, path, side: side === "base" ? "old" : "new",
            } }, sideSchema, signal);
            if (capturedSide.content.state === "absent") {
              if (result.outcome !== "unavailable" || result.code !== "ENOENT") reason = "Native side absence differs from the captured revision";
            } else if (capturedSide.content.state !== "present" || result.outcome !== "available" ||
              result.file.contentEncoding !== "utf8" || result.file.sizeBytes !== Buffer.byteLength(result.file.content) ||
              result.file.sizeBytes !== capturedSide.content.byteLength || result.file.sizeBytes > LIMITS.textItemBytes ||
              result.file.content.includes("\0") ||
              (result.file.path !== path && result.file.path !== `${comparison.capture.comparison.repositoryRoot}/${path}`) ||
              digest(result.file.content) !== capturedSide.content.digest) {
              reason = "Native source side is unavailable, incomplete, binary, or differs from the captured digest";
            }
            if (reason) break;
          }
        }
        if (reason || !native) mappings.push(unavailable(file.pathId, reason ?? "Native file is unavailable"));
        else {
          nativeById.set(file.pathId, native);
          mappings.push({ schemaVersion: 1, state: "verified", pathId: file.pathId,
            repositoryRoot: comparison.capture.comparison.repositoryRoot, nativePath: native.path, nativeRevision: native.revision,
            capturedRevision: file.revision, target, viewed: false });
        }
      }
      const paths = [...nativeById.values()].map((file) => file.path);
      const viewed = new Map<string, string[]>();
      for (let offset = 0; offset < paths.length; offset += 500) {
        const batch = paths.slice(offset, offset + 500);
        const response = await rpc("viewed", { environmentId: comparison.environmentId, target, paths: batch }, viewedSchema, signal);
        if (response.files.some((file) => !batch.includes(file.path))) return blocked("Native Viewed response contains unrequested paths");
        for (const file of response.files) { const revisions = viewed.get(file.path) ?? []; revisions.push(file.revision); viewed.set(file.path, revisions); }
      }
      if (!await metadataMatches(comparison, signal)) return blocked("Comparison metadata changed during native compatibility checks");
      const after = await rpc("files", input, filesSchema, signal);
      const afterProblem = snapshotProblem(after, comparison);
      if (afterProblem || after.outcome !== "available") return blocked(afterProblem ?? "Native comparison is unavailable");
      const afterIndex = indexSnapshot(after);
      return { refreshed: true, mappings: mappings.map((mapping) => {
        if (mapping.state !== "verified") return mapping;
        const file = capturedById.get(mapping.pathId)!;
        const current = matchingFile(afterIndex, file);
        if (!current || current.revision !== mapping.nativeRevision || modeProblem(afterIndex, current, file)) {
          return unavailable(mapping.pathId, "Native revision or mode evidence changed during compatibility checks");
        }
        const revisions = viewed.get(mapping.nativePath) ?? [];
        if (revisions.length > 1) return unavailable(mapping.pathId, "Native Viewed state is ambiguous for this path");
        return { ...mapping, viewed: revisions[0] === mapping.nativeRevision };
      }) };
    } catch (failureValue) {
      if (signal.aborted) throw new Failure("canceled", "Viewed action canceled");
      return blocked(failureValue instanceof Failure ? failureValue.message : "Native Git or captured metadata is unavailable or incompatible");
    }
  }
  async function mutate(report: ReviewReport, comparison: ComparisonIdentity, pathIds: readonly string[], viewed: boolean, signal: AbortSignal): Promise<Outcome<ViewedResult>> {
    try {
      check(signal); assertReportComparison(report, comparison);
      const ids = [...new Set(z.array(pathIdSchema).max(LIMITS.manifestEntries).parse(pathIds))];
      const known = new Set(comparison.capture.manifest.files.map((file) => file.pathId));
      if (ids.some((id) => !known.has(id))) throw new Failure("not_found", "Selected path does not belong to the captured comparison");
      if (!ids.length) return ok({ schemaVersion: 1, outcomes: [], refreshed: true, mappings: [] });
      const initial = await inspect(comparison, signal, new Set(ids));
      const mappingsById = new Map(initial.mappings.map((mapping) => [mapping.pathId, mapping]));
      const groupBlocked = viewed && ids.some((id) => mappingsById.get(id)?.state !== "verified");
      const outcomes: ViewedResult["outcomes"] = [];
      for (const pathId of ids) {
        const original = mappingsById.get(pathId);
        if (!original || original.state !== "verified") { outcomes.push({ pathId, state: "unavailable", reason: original?.reason ?? "Native mapping is unavailable" }); continue; }
        if (groupBlocked) { outcomes.push({ pathId, state: "unavailable", reason: "Group marking requires verified mappings for every selected file" }); continue; }
        try {
          check(signal);
          const current = (await inspect(comparison, signal, new Set([pathId]))).mappings[0];
          if (!current || current.state !== "verified" || current.nativeRevision !== original.nativeRevision ||
            JSON.stringify(capturedRevisionSchema.parse(current.capturedRevision)) !== JSON.stringify(capturedRevisionSchema.parse(original.capturedRevision))) {
            outcomes.push({ pathId, state: "stale_skip", reason: "Captured revision no longer has the original verified native mapping" }); continue;
          }
          await rpc(viewed ? "markViewed" : "clearViewed", {
            environmentId: comparison.environmentId, target: original.target, path: original.nativePath,
            ...(viewed ? { revision: original.nativeRevision } : {}),
          }, mutationSchema, signal);
          outcomes.push({ pathId, state: "success", viewed });
        } catch (failureValue) {
          outcomes.push({ pathId, state: "failed", error: error(signal.aborted ? "canceled" : "native_unavailable",
            signal.aborted ? "Action canceled; this file's mutation was not confirmed" : "Native Viewed mutation failed for this file") });
        }
      }
      if (signal.aborted) return ok({ schemaVersion: 1, outcomes, refreshed: false,
        mappings: initial.mappings.map((mapping) => unavailable(mapping.pathId, "Native state could not be refreshed after cancellation")) });
      const refreshed = await inspect(comparison, signal);
      return ok({ schemaVersion: 1, outcomes, refreshed: refreshed.refreshed, mappings: refreshed.mappings });
    } catch (failureValue) { return failed(failureValue); }
  }
  return {
    mappings: async (comparison, signal) => {
      try { return ok((await inspect(comparison, signal)).mappings); } catch (failureValue) { return failed(failureValue); }
    },
    markFilesViewed: async (report, comparison, pathIds, signal) => mutate(report, comparison, pathIds, true, signal),
    clearFilesViewed: async (report, comparison, pathIds, signal) => mutate(report, comparison, pathIds, false, signal),
    getEvidence: async (report, evidence, signal) => {
      try {
        check(signal);
        const canonical = evidenceMetadataSchema.parse(evidence);
        const registered = report.evidence.filter((entry) => entry.evidenceId === evidence.evidenceId);
        if (registered.length !== 1 || canonical.captureId !== report.comparison.capture.captureId ||
          JSON.stringify(evidenceMetadataSchema.parse(registered[0])) !== JSON.stringify(canonical) ||
          (canonical.relationship.kind === "unchanged" && canonical.relationship.captureId !== canonical.captureId)) {
          throw new Failure("invalid_evidence", "Evidence does not belong to the supplied immutable report");
        }
        const unavailablePreview = (reason: string): EvidencePreview => ({ schemaVersion: 1, state: "unavailable", reason,
          message: "Captured source is no longer available", currentNavigation: { path: canonical.path, label: "Current source" } });
        if (canonical.validation !== "validated") return ok(unavailablePreview("Evidence was not validated"));
        let result: HostOutput<"readEvidence">;
        try {
          result = await collector.readEvidence({ schemaVersion: 1, rootPath: report.comparison.capture.comparison.repositoryRoot,
            comparison: report.comparison.capture.comparison, evidence: canonical }, { hostId: report.comparison.hostId, signal });
        } catch {
          if (signal.aborted) throw new Failure("canceled", "Source preview canceled");
          return ok(unavailablePreview("Captured source host is unavailable"));
        }
        check(signal);
        if (result.status !== "ok") {
          if (result.error.code === "canceled") throw new Failure("canceled", "Source preview canceled");
          return ok(unavailablePreview("Captured source could not be retrieved from its owning host"));
        }
        const parsed = evidencePreviewSchema.safeParse(result.value);
        if (!parsed.success) throw new Failure("invalid_evidence", "Host returned an invalid captured source preview");
        const preview = parsed.data;
        if (preview.state === "available") {
          let lineCount = preview.text.length && !preview.text.endsWith("\n") ? 1 : 0;
          for (let index = 0; index < preview.text.length; index++) if (preview.text.charCodeAt(index) === 10) lineCount++;
          if (JSON.stringify(evidenceMetadataSchema.parse(preview.evidence)) !== JSON.stringify(canonical) ||
            digest(preview.text) !== canonical.digest || preview.text.includes("\0") || lineCount !== canonical.lineCount ||
            (preview.source !== "active_capture" && preview.source !== (canonical.side === "base" ? "verified_base" : "verified_final"))) {
            throw new Failure("invalid_evidence", "Host preview does not match the captured evidence");
          }
        }
        return ok(preview.state === "unavailable" ? unavailablePreview(preview.reason) : preview);
      } catch (failureValue) { return failed(failureValue); }
    },
  };
};
