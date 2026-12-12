import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, writeFile, chmod, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { z } from "zod";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import hostEntry from "./host.js";
import { createComparisonAdapter, discoverRepositories } from "./comparison.js";
import type { DiscoveredRepository } from "./comparison.js";
import {
  DEFAULT_COLLECTION_LIMITS, LIMITS, capturedRevisionSchema, comparisonIdentitySchema,
  evidenceMetadataSchema, reportSchema,
} from "./contract.js";
import type {
  CapturedFile, CapturedRevision, Collector, ComparisonIdentity, EvidenceMetadata, EvidencePreview,
  Outcome, ReviewReport,
} from "./contract.js";

const signal = new AbortController().signal;
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const cleanups: (() => unknown | Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
function value<T>(result: Outcome<T>): T { if (result.status !== "ok") throw new Error(JSON.stringify(result.error)); return result.value; }
const ok = <T>(result: T): Extract<Outcome<T>, { status: "ok" }> => ({ schemaVersion: 1, status: "ok", value: result });
type NativeCall = { pluginId: string; method: string; input: {
  environmentId?: string; target?: { type: string; mergeBaseBranch?: string }; ignoreWhitespace?: boolean;
  path?: string; paths?: string[]; revision?: string; query?: { target: string; mergeBaseRef: string; path: string; side: "old" | "new" };
}; outputSchema: z.ZodType; signal?: AbortSignal };
type Spec = { path: string; base: string | null; final: string | null; previousPath?: string;
  baseMode?: CapturedRevision["base"]["mode"]; finalMode?: CapturedRevision["final"]["mode"]; kind?: CapturedFile["changeKind"]; binary?: boolean };
const normal = (path = "file.txt"): Spec => ({ path, base: "before\n", final: "after\n" });
function comparisonFor(specs: Spec[] = [normal()]): ComparisonIdentity {
  const files = specs.map((spec, index): CapturedFile => {
    const kind = spec.kind ?? (spec.base === null ? "added" : spec.final === null ? "deleted" : spec.previousPath ? "renamed" : "modified");
    const baseMode = spec.base === null ? null : spec.baseMode ?? "100644";
    const finalMode = spec.final === null ? null : spec.finalMode ?? "100644";
    const revision = capturedRevisionSchema.parse({ schemaVersion: 1, oldPath: spec.base === null ? null : spec.previousPath ?? spec.path,
      newPath: spec.final === null ? null : spec.path,
      base: { mode: baseMode, content: spec.base === null ? { state: "absent" } : { state: "present", digest: hash(spec.base), byteLength: Buffer.byteLength(spec.base) } },
      final: { mode: finalMode, content: spec.final === null ? { state: "absent" } : { state: "present", digest: hash(spec.final), byteLength: Buffer.byteLength(spec.final) } } });
    return { schemaVersion: 1, pathId: `p${index}`, path: spec.path, previousPath: spec.previousPath ?? null, changeKind: kind,
      binary: spec.binary ?? false, origin: spec.base === null ? "untracked" : "tracked", revision,
      revisionFingerprint: hash(JSON.stringify(revision)), textItemIds: [], omissionReasons: [] };
  });
  const metadata = { schemaVersion: 1, repositoryRoot: "/canonical/repo", selectedRef: "refs/remotes/origin/main",
    targetCommit: "a".repeat(40), headCommit: "b".repeat(40), mergeBaseCommit: "c".repeat(40) };
  const manifest = { schemaVersion: 1, files, completeness: "complete", remainingCount: 0, limitsReached: [] };
  return comparisonIdentitySchema.parse({ schemaVersion: 1, environmentId: "selected-environment", hostId: "selected-host", repositoryId: "selected-repository",
    capture: { schemaVersion: 1, captureId: "capture", comparison: metadata, capturedAt: 123, fingerprint: hash(JSON.stringify({ comparison: metadata, manifest })),
      manifest, limits: DEFAULT_COLLECTION_LIMITS } });
}
function reportFor(comparison: ComparisonIdentity, evidence: EvidenceMetadata[] = []): ReviewReport {
  const capture = comparison.capture;
  return reportSchema.parse({ schemaVersion: 1, reportId: "report", runId: "run", threadId: "invoker", generation: 1,
    comparison: { schemaVersion: 1, environmentId: comparison.environmentId, hostId: comparison.hostId, repositoryId: comparison.repositoryId,
      capture: { schemaVersion: 1, captureId: capture.captureId, capturedAt: capture.capturedAt, comparison: capture.comparison, fingerprint: capture.fingerprint,
        manifestCompleteness: capture.manifest.completeness, capturedFileCount: capture.manifest.files.length, remainingCount: capture.manifest.remainingCount } },
    execution: { schemaVersion: 1, providerId: "provider", model: "model", permissionMode: "auto", reasoningLevel: "high", serviceTier: "default", sessionOptions: {} },
    publishedAt: 456, groups: [], unclassified: { files: capture.manifest.files.map((file) => ({ pathId: file.pathId })), reason: capture.manifest.files.length ? "Review material" : null },
    coverage: { schemaVersion: 1, collectionCompleteness: capture.manifest.completeness, collectedMetadataFiles: capture.manifest.files.length,
      suppliedTextFiles: 0, suppliedTextBytes: 0, analyzedPathIds: [], metadataOnlyFiles: capture.manifest.files.length, omittedFiles: 0,
      omissions: [], remainingCount: capture.manifest.remainingCount, investigation: { completeness: "not_performed", additionalFilesRead: null,
        additionalTextBytes: null, elapsedMilliseconds: null, limitsReached: [], unfinishedWork: [] } }, evidence, empty: capture.manifest.files.length === 0 });
}
function evidenceFor(comparison: ComparisonIdentity, side: "base" | "final" = "final", text = "after\n"): EvidenceMetadata {
  const file = comparison.capture.manifest.files[0]!;
  return evidenceMetadataSchema.parse({ schemaVersion: 1, evidenceId: "evidence", captureId: comparison.capture.captureId,
    path: side === "base" ? file.revision.oldPath : file.revision.newPath, side, digest: hash(text), range: { start: 1, end: 1 }, role: "observation",
    relationship: { kind: "changed", pathId: file.pathId }, mode: file.revision[side].mode, byteLength: Buffer.byteLength(text), lineCount: 1,
    validation: "validated", validatedAt: 345, unavailableReason: null });
}
function nativePatch(file: CapturedFile) {
  const header = [`diff --git a/${file.revision.oldPath ?? file.path} b/${file.revision.newPath ?? file.path}`];
  if (!file.revision.base.mode) header.push(`new file mode ${file.revision.final.mode}`, "index 0000000..2222222");
  else if (!file.revision.final.mode) header.push(`deleted file mode ${file.revision.base.mode}`, "index 1111111..0000000");
  else if (file.revision.base.mode !== file.revision.final.mode) header.push(`old mode ${file.revision.base.mode}`, `new mode ${file.revision.final.mode}`, "index 1111111..2222222");
  else header.push(`index 1111111..2222222 ${file.revision.base.mode}`);
  header.push("--- a/source", "+++ b/source", "@@ -1 +1 @@", "-before", "+after", "");
  return header.join("\n");
}
function fixture(specs: Spec[] = [normal()], suppliedCollector?: Collector) {
  const comparison = comparisonFor(specs);
  const native = { outcome: "available" as const, truncated: false, shortstat: "", mergeBaseRef: comparison.capture.comparison.mergeBaseCommit,
    repos: [{ label: "Repository", rootPath: comparison.capture.comparison.repositoryRoot, source: "main" as const, error: null as string | null }],
    files: comparison.capture.manifest.files.map((file) => ({ path: file.path, previousPath: file.previousPath,
      changeKind: file.changeKind === "mode_changed" ? "modified" : file.changeKind, binary: file.binary, origin: file.origin,
      additions: 1, deletions: 1, loadMode: "auto", revision: `opaque revision for ${file.path} => {not a digest}` })),
    initialPatches: comparison.capture.manifest.files.map((file) => ({ path: file.path, patch: nativePatch(file), truncated: false })) };
  const state = { native, marked: new Map<string, string>(), calls: [] as NativeCall[], filesReads: 0,
    override: undefined as ((call: NativeCall) => unknown | Promise<unknown>) | undefined };
  const unavailable = async () => ({ schemaVersion: 1 as const, status: "error" as const,
    error: { schemaVersion: 1 as const, code: "repository_unavailable" as const, message: "Operation is not part of this fixture", retryable: false } });
  const collector: Collector = suppliedCollector ?? {
    inspectRepository: unavailable, captureComparison: unavailable, readCapture: unavailable, releaseCapture: unavailable,
    validateCapture: unavailable, validateEvidence: unavailable,
    inspectComparison: vi.fn(async () => ok(comparison.capture.comparison)),
    readEvidence: vi.fn(async () => ok<EvidencePreview>({ schemaVersion: 1, state: "unavailable", reason: "No source", message: "Captured source is no longer available", currentNavigation: null })),
  };
  const host = createFakePluginHost({ pluginId: "hand-review" }); cleanups.push(() => host.harness.lifecycle.dispose());
  host.harness.sdk.stub("plugins.callRpc", async (call: NativeCall) => {
    state.calls.push(call); if (call.method === "files") state.filesReads++;
    if (call.pluginId !== "bb--git") throw new Error("Wrong plugin");
    const replacement = await state.override?.(call);
    if (replacement !== undefined) return call.outputSchema.parse(replacement);
    if (call.method === "files") return call.outputSchema.parse(structuredClone(state.native));
    if (call.method === "viewed") return call.outputSchema.parse({ files: [...state.marked].filter(([path]) => call.input.paths?.includes(path)).map(([path, revision]) => ({ path, revision })) });
    if (call.method === "markViewed") { state.marked.set(call.input.path!, call.input.revision!); return call.outputSchema.parse({ ok: true }); }
    if (call.method === "clearViewed") { if (!call.input.path) throw new Error("Target-wide clear is forbidden"); state.marked.delete(call.input.path); return call.outputSchema.parse({ ok: true }); }
    if (call.method === "fileSide") {
      const query = call.input.query!;
      const spec = specs.find((spec) => (query.side === "old" ? spec.previousPath ?? spec.path : spec.path) === query.path);
      const content = query.side === "old" ? spec?.base : spec?.final;
      return call.outputSchema.parse(content === null || content === undefined ? { outcome: "unavailable", code: "ENOENT", message: "Absent side" } : {
        outcome: "available", file: { path: query.path, content, contentEncoding: "utf8", sizeBytes: Buffer.byteLength(content) } });
    }
    throw new Error(`Unexpected native operation: ${call.method}`);
  });
  return { ...host, comparison, state, collector, report: reportFor(comparison), adapter: createComparisonAdapter(host.bb, collector) };
}

describe("captured comparison native compatibility", () => {
  it("maps exact source and modes while treating revisions as opaque and reading native Viewed state", async () => {
    const f = fixture(); const revision = f.state.native.files[0]!.revision; f.state.marked.set("file.txt", revision);
    expect(value(await f.adapter.mappings(f.comparison, signal))).toMatchObject([{ state: "verified", nativeRevision: revision, viewed: true,
      repositoryRoot: "/canonical/repo", nativePath: "file.txt", target: { type: "all", mergeBaseBranch: "refs/remotes/origin/main" } }]);
    expect(f.state.marked.get("file.txt")).toBe(revision);
    expect(f.state.calls.filter((call) => call.method === "markViewed" || call.method === "clearViewed")).toEqual([]);
    expect(vi.mocked(f.collector.inspectComparison)).toHaveBeenCalledWith({ schemaVersion: 1, rootPath: "/canonical/repo", selectedRef: "refs/remotes/origin/main" }, { hostId: "selected-host", signal });
    for (const call of f.state.calls.filter((call) => call.method === "files" || call.method === "viewed")) {
      expect(call.input).toMatchObject({ environmentId: "selected-environment", target: { type: "all", mergeBaseBranch: "refs/remotes/origin/main" } });
    }
  });

  it.each([
    { path: "added.txt", base: null, final: "added\n" },
    { path: "deleted.txt", base: "deleted\n", final: null },
    { path: "new-name.txt", previousPath: "old-name.txt", base: "before\n", final: "after\n" },
    { ...normal("executable.sh"), baseMode: "100644", finalMode: "100755", kind: "mode_changed" },
  ] as Spec[])("establishes both source sides and modes for $path", async (spec) => {
    const f = fixture([spec]); const mappings = value(await f.adapter.mappings(f.comparison, signal));
    expect(mappings).toMatchObject([{ state: "verified", capturedRevision: f.comparison.capture.manifest.files[0]!.revision }]);
    if (spec.previousPath) expect(f.state.calls.find((call) => call.input.query?.side === "old")?.input.query?.path).toBe(spec.previousPath);
  });

  it.each(["truncated", "wrong root", "multiple roots", "base mismatch", "missing base", "missing path", "duplicate path", "wrong kind", "wrong previous path", "binary", "too long revision"])("disables actions for %s", async (reason) => {
    const f = fixture();
    if (reason === "truncated") f.state.native.truncated = true;
    if (reason === "wrong root") f.state.native.repos[0]!.rootPath = "/another/repo";
    if (reason === "multiple roots") f.state.native.repos.push({ ...f.state.native.repos[0]!, rootPath: "/another/repo" });
    if (reason === "base mismatch") f.state.native.mergeBaseRef = "d".repeat(40);
    if (reason === "missing base") f.state.native.mergeBaseRef = "";
    if (reason === "missing path") f.state.native.files = [];
    if (reason === "duplicate path") f.state.native.files.push({ ...f.state.native.files[0]! });
    if (reason === "wrong kind") f.state.native.files[0]!.changeKind = "added";
    if (reason === "wrong previous path") f.state.native.files[0]!.previousPath = "different.txt";
    if (reason === "binary") f.state.native.files[0]!.binary = true;
    if (reason === "too long revision") f.state.native.files[0]!.revision = "opaque".repeat(200);
    expect(value(await f.adapter.mappings(f.comparison, signal))).toMatchObject([{ state: "unavailable", reason: expect.any(String) }]);
    expect(f.state.marked.size).toBe(0);
  });

  it.each(["missing", "truncated", "duplicate", "no mode", "wrong mode", "contradictory", "two patches", "mode only in hunk"])("fails closed on %s native mode evidence", async (reason) => {
    const f = fixture(); const patch = f.state.native.initialPatches[0]!;
    if (reason === "missing") f.state.native.initialPatches = [];
    if (reason === "truncated") patch.truncated = true;
    if (reason === "duplicate") f.state.native.initialPatches.push({ ...patch });
    if (reason === "no mode") patch.patch = patch.patch.replace(" 100644\n", "\n");
    if (reason === "wrong mode") patch.patch = patch.patch.replace("100644", "100755");
    if (reason === "contradictory") patch.patch = patch.patch.replace("index ", "old mode 100755\nindex ");
    if (reason === "two patches") patch.patch += "diff --git a/other b/other\nindex a..b 100644\n";
    if (reason === "mode only in hunk") patch.patch = "diff --git a/file.txt b/file.txt\n@@ -1 +1 @@\n+index a..b 100644\n";
    expect(value(await f.adapter.mappings(f.comparison, signal))).toMatchObject([{ state: "unavailable" }]);
  });

  it.each(["digest", "encoding", "size", "path", "missing source", "binary source"])("rejects incomplete or mismatching native side %s", async (reason) => {
    const f = fixture(); f.state.override = (call) => {
      if (call.method !== "fileSide" || call.input.query?.side !== "new") return undefined;
      if (reason === "missing source") return { outcome: "unavailable", code: "file_too_large", message: "Too large" };
      return { outcome: "available", file: { path: reason === "path" ? "wrong.txt" : "file.txt",
        content: reason === "digest" ? "other\n" : reason === "binary source" ? "after\0" : "after\n",
        contentEncoding: reason === "encoding" ? "base64" : "utf8", sizeBytes: reason === "size" ? 100 : 6 } };
    };
    expect(value(await f.adapter.mappings(f.comparison, signal))).toMatchObject([{ state: "unavailable" }]);
  });

  it("does not equate an empty present source side with an absent side", async () => {
    const f = fixture([{ path: "new.txt", base: null, final: "new\n" }]);
    f.state.override = (call) => call.method === "fileSide" && call.input.query?.side === "old"
      ? { outcome: "available", file: { path: "new.txt", content: "", contentEncoding: "utf8", sizeBytes: 0 } } : undefined;
    expect(value(await f.adapter.mappings(f.comparison, signal))).toMatchObject([{ state: "unavailable" }]);
  });

  it("keeps metadata-only, symlink, submodule and unsupported object-format mappings unavailable", async () => {
    const f = fixture(); const file = f.comparison.capture.manifest.files[0]!;
    file.revision.final.content = { state: "omitted", reason: "initial_file_limit", digest: hash("after\n"), byteLength: 6 };
    expect(value(await f.adapter.mappings(f.comparison, signal))).toMatchObject([{ state: "unavailable" }]);
    for (const mode of ["120000", "160000"] as const) {
      const other = fixture([{ ...normal(), baseMode: mode, finalMode: mode }]);
      expect(value(await other.adapter.mappings(other.comparison, signal))).toMatchObject([{ state: "unavailable" }]);
    }
    const sha256 = fixture(); const metadata = sha256.comparison.capture.comparison;
    metadata.headCommit = "a".repeat(64); metadata.targetCommit = "b".repeat(64); metadata.mergeBaseCommit = "c".repeat(64);
    sha256.state.native.mergeBaseRef = metadata.mergeBaseCommit;
    expect(value(await sha256.adapter.mappings(sha256.comparison, signal))).toMatchObject([{ state: "unavailable", reason: expect.stringContaining("object format") }]);
  });

  it.each(["not applicable", "unavailable", "disabled", "malformed"])("discloses native %s without creating progress storage", async (reason) => {
    const f = fixture(); f.state.override = () => {
      if (reason === "disabled") throw new Error("Plugin disabled");
      if (reason === "malformed") return { outcome: "available" };
      return reason === "not applicable" ? { outcome: "not_applicable", reason: "non_git_environment", message: "Not Git" }
        : { outcome: "unavailable", failure: { code: "permission_denied", workspacePath: "/canonical/repo", message: "Denied" } };
    };
    expect(value(await f.adapter.mappings(f.comparison, signal))).toMatchObject([{ state: "unavailable" }]);
    expect(f.state.marked.size).toBe(0);
  });

  it("requires metadata and opaque revision stability around compatibility reads", async () => {
    const metadata = fixture(); vi.mocked(metadata.collector.inspectComparison).mockResolvedValueOnce(ok(metadata.comparison.capture.comparison))
      .mockResolvedValueOnce(ok({ ...metadata.comparison.capture.comparison, headCommit: "d".repeat(40) }));
    expect(value(await metadata.adapter.mappings(metadata.comparison, signal))).toMatchObject([{ state: "unavailable" }]);
    const revision = fixture(); revision.state.override = (call) => { if (call.method === "files" && revision.state.filesReads === 2) revision.state.native.files[0]!.revision = "new opaque revision"; };
    expect(value(await revision.adapter.mappings(revision.comparison, signal))).toMatchObject([{ state: "unavailable" }]);
  });

  it("counts only matching native marks and rejects duplicate Viewed rows", async () => {
    const f = fixture(); f.state.marked.set("file.txt", "older opaque revision");
    expect(value(await f.adapter.mappings(f.comparison, signal))).toMatchObject([{ state: "verified", viewed: false }]);
    f.state.override = (call) => call.method === "viewed" ? { files: [{ path: "file.txt", revision: "one" }, { path: "file.txt", revision: "two" }] } : undefined;
    expect(value(await f.adapter.mappings(f.comparison, signal))).toMatchObject([{ state: "unavailable" }]);
  });
});

describe("explicit file-level native Viewed actions", () => {
  it("marks only explicitly selected captured revisions, deduplicates paths and refreshes native state", async () => {
    const f = fixture([normal("a.txt"), normal("b.txt")]);
    const result = value(await f.adapter.markFilesViewed(f.report, f.comparison, ["p0", "p0"], signal));
    expect(result).toMatchObject({ refreshed: true, outcomes: [{ pathId: "p0", state: "success", viewed: true }],
      mappings: [{ pathId: "p0", state: "verified", viewed: true }, { pathId: "p1", state: "verified", viewed: false }] });
    expect([...f.state.marked]).toEqual([["a.txt", f.state.native.files[0]!.revision]]);
  });

  it("requires every selected group member to map before any group mark", async () => {
    const f = fixture([normal("a.txt"), { ...normal("b.txt"), binary: true }]);
    const result = value(await f.adapter.markFilesViewed(f.report, f.comparison, ["p0", "p1"], signal));
    expect(result.outcomes).toMatchObject([{ state: "unavailable" }, { state: "unavailable" }]); expect(f.state.marked.size).toBe(0);
  });

  it.each(["opaque revision", "source content"])("does not mark a changed %s after the upfront group check", async (change) => {
    const f = fixture(); const original = f.state.native.files[0]!.revision;
    f.state.override = (call) => {
      if (f.state.filesReads >= 3 && change === "opaque revision" && call.method === "files") f.state.native.files[0]!.revision = "replacement opaque revision";
      if (f.state.filesReads >= 3 && change === "source content" && call.method === "fileSide" && call.input.query?.side === "new") {
        return { outcome: "available", file: { path: "file.txt", content: "newer\n", contentEncoding: "utf8", sizeBytes: 6 } };
      }
    };
    expect(value(await f.adapter.markFilesViewed(f.report, f.comparison, ["p0"], signal)).outcomes).toMatchObject([{ state: "stale_skip" }]);
    expect(f.state.marked.size).toBe(0); expect(f.state.calls.some((call) => call.method === "markViewed" && call.input.revision !== original)).toBe(false);
  });

  it("retains successful group marks when another file's native mutation fails", async () => {
    const f = fixture([normal("a.txt"), normal("b.txt")]);
    f.state.override = (call) => { if (call.method === "markViewed" && call.input.path === "b.txt") throw new Error("Native write failed"); };
    const result = value(await f.adapter.markFilesViewed(f.report, f.comparison, ["p0", "p1"], signal));
    expect(result).toMatchObject({ refreshed: true, outcomes: [{ pathId: "p0", state: "success" }, { pathId: "p1", state: "failed" }],
      mappings: [{ viewed: true }, { viewed: false }] });
    expect([...f.state.marked.keys()]).toEqual(["a.txt"]);
  });

  it("preserves successful outcomes when native state cannot be refreshed", async () => {
    const f = fixture(); let mutated = false;
    f.state.override = (call) => {
      if (call.method === "markViewed") mutated = true;
      if (call.method === "files" && mutated) throw new Error("Native read disconnected");
    };
    const result = value(await f.adapter.markFilesViewed(f.report, f.comparison, ["p0"], signal));
    expect(result).toMatchObject({ refreshed: false, outcomes: [{ state: "success", viewed: true }], mappings: [{ state: "unavailable" }] });
    expect(f.state.marked.has("file.txt")).toBe(true);
  });

  it("clears only selected explicit paths and preserves unrelated native marks", async () => {
    const f = fixture([normal("a.txt"), normal("b.txt")]);
    for (const file of f.state.native.files) f.state.marked.set(file.path, file.revision);
    const result = value(await f.adapter.clearFilesViewed(f.report, f.comparison, ["p0"], signal));
    expect(result.outcomes).toMatchObject([{ pathId: "p0", state: "success", viewed: false }]);
    expect([...f.state.marked.keys()]).toEqual(["b.txt"]);
    expect(f.state.calls.filter((call) => call.method === "clearViewed").map((call) => call.input.path)).toEqual(["a.txt"]);
  });

  it("rejects unknown paths and substituted comparison identities before any mutation", async () => {
    const f = fixture();
    expect(await f.adapter.markFilesViewed(f.report, f.comparison, ["unknown"], signal)).toMatchObject({ status: "error", error: { code: "not_found" } });
    expect(await f.adapter.clearFilesViewed(f.report, { ...f.comparison, hostId: "other-host" }, ["p0"], signal)).toMatchObject({ status: "error", error: { code: "invalid_state" } });
    expect(f.state.marked.size).toBe(0); expect(f.state.calls).toEqual([]);
  });

  it("does not reset unchanged native marks on reruns or when another chat reads the comparison", async () => {
    const f = fixture(); f.state.marked.set("file.txt", f.state.native.files[0]!.revision);
    const rerun = structuredClone(f.comparison); rerun.capture.captureId = "rerun";
    const otherAdapter = createComparisonAdapter(f.bb, f.collector);
    expect(value(await otherAdapter.mappings(rerun, signal))).toMatchObject([{ viewed: true }]);
    const changed = comparisonFor([{ ...normal(), final: "newer\n" }]); changed.capture.captureId = "changed-rerun";
    f.state.native.files[0]!.revision = "changed native revision";
    f.state.override = (call) => call.method === "fileSide" && call.input.query?.side === "new"
      ? { outcome: "available", file: { path: "file.txt", content: "newer\n", contentEncoding: "utf8", sizeBytes: 6 } } : undefined;
    expect(value(await otherAdapter.mappings(changed, signal))).toMatchObject([{ viewed: false }]);
    expect(f.state.marked.size).toBe(1); expect(f.state.calls.filter((call) => call.method === "clearViewed")).toEqual([]);
  });

  it("retains partial success when cancellation stops later group mutations", async () => {
    const f = fixture([normal("a.txt"), normal("b.txt")]); const controller = new AbortController();
    f.state.override = (call) => { if (call.method === "files" && f.state.filesReads === 5) controller.abort(); };
    const result = value(await f.adapter.markFilesViewed(f.report, f.comparison, ["p0", "p1"], controller.signal));
    expect(result).toMatchObject({ refreshed: false, outcomes: [{ state: "success" }, { state: "failed", error: { code: "canceled" } }] });
    expect([...f.state.marked.keys()]).toEqual(["a.txt"]);
  });

  it("honors cancellation before any source or native calls", async () => {
    const f = fixture(); const controller = new AbortController(); controller.abort();
    expect(await f.adapter.mappings(f.comparison, controller.signal)).toMatchObject({ status: "error", error: { code: "canceled" } });
    expect(await f.adapter.markFilesViewed(f.report, f.comparison, ["p0"], controller.signal)).toMatchObject({ status: "error", error: { code: "canceled" } });
    expect(f.state.calls).toEqual([]);
  });

  it("returns an empty comparison without invoking or mutating native progress", async () => {
    const f = fixture([]);
    expect(value(await f.adapter.mappings(f.comparison, signal))).toEqual([]);
    expect(value(await f.adapter.markFilesViewed(f.report, f.comparison, [], signal))).toEqual({ schemaVersion: 1, outcomes: [], refreshed: true, mappings: [] });
    expect(f.state.calls).toEqual([]);
  });
});

describe("report-bound captured source navigation", () => {
  it.each(["active_capture", "verified_final"] as const)("routes %s previews only through the owning collector", async (source) => {
    const f = fixture(); const evidence = evidenceFor(f.comparison); const report = reportFor(f.comparison, [evidence]);
    vi.mocked(f.collector.readEvidence).mockResolvedValue(ok({ schemaVersion: 1, state: "available", evidence, text: "after\n", source }));
    expect(value(await f.adapter.getEvidence(report, evidence, signal))).toMatchObject({ state: "available", source, text: "after\n" });
    expect(f.collector.readEvidence).toHaveBeenCalledWith({ schemaVersion: 1, rootPath: "/canonical/repo", comparison: f.comparison.capture.comparison, evidence }, { hostId: "selected-host", signal });
    expect(f.state.calls).toEqual([]);
  });

  it("keeps missing captured text unavailable and labels current navigation separately", async () => {
    const f = fixture(); const evidence = evidenceFor(f.comparison); const report = reportFor(f.comparison, [evidence]);
    expect(value(await f.adapter.getEvidence(report, evidence, signal))).toMatchObject({ state: "unavailable", message: "Captured source is no longer available" });
    vi.mocked(f.collector.readEvidence).mockResolvedValue({ schemaVersion: 1, status: "error", error: { schemaVersion: 1, code: "evidence_unavailable", message: "No captured source", retryable: false } });
    expect(value(await f.adapter.getEvidence(report, evidence, signal))).toMatchObject({ state: "unavailable", currentNavigation: { path: "file.txt", label: "Current source" } });
  });

  it("rejects forged evidence and a host response containing different source", async () => {
    const f = fixture(); const evidence = evidenceFor(f.comparison); const report = reportFor(f.comparison, [evidence]);
    for (const forged of [{ ...evidence, captureId: "other" }, { ...evidence, mode: "100755" as const }, { ...evidence, role: "dependency" as const }]) {
      expect(await f.adapter.getEvidence(report, forged, signal)).toMatchObject({ status: "error", error: { code: "invalid_evidence" } });
    }
    expect(f.collector.readEvidence).not.toHaveBeenCalled();
    vi.mocked(f.collector.readEvidence).mockResolvedValue(ok({ schemaVersion: 1, state: "available", evidence, text: "wrong\n", source: "verified_final" }));
    expect(await f.adapter.getEvidence(report, evidence, signal)).toMatchObject({ status: "error", error: { code: "invalid_evidence" } });
    vi.mocked(f.collector.readEvidence).mockResolvedValue(ok({ schemaVersion: 1, state: "available", evidence, text: "after\n", source: "verified_base" }));
    expect(await f.adapter.getEvidence(report, evidence, signal)).toMatchObject({ status: "error", error: { code: "invalid_evidence" } });
  });

  it("reports disconnected evidence hosts as unavailable and rejects malformed or contradictory previews", async () => {
    const f = fixture(); const evidence = evidenceFor(f.comparison); const report = reportFor(f.comparison, [evidence]);
    vi.mocked(f.collector.readEvidence).mockRejectedValueOnce(new Error("Host disconnected"));
    expect(value(await f.adapter.getEvidence(report, evidence, signal))).toMatchObject({ state: "unavailable", currentNavigation: { path: "file.txt", label: "Current source" } });
    const wrongLines = evidenceMetadataSchema.parse({ ...evidence, lineCount: 2 });
    const wrongReport = reportFor(f.comparison, [wrongLines]);
    vi.mocked(f.collector.readEvidence).mockResolvedValue(ok({ schemaVersion: 1, state: "available", evidence: wrongLines, text: "after\n", source: "verified_final" }));
    expect(await f.adapter.getEvidence(wrongReport, wrongLines, signal)).toMatchObject({ status: "error", error: { code: "invalid_evidence" } });
  });

  it("verifies deleted base source and final source digest and mode after actual collector scratch release", async () => {
    const directory = await mkdtemp(join(tmpdir(), "hand-review-comparison-")); cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const root = join(directory, "repo"); await mkdir(root); const exec = promisify(execFile);
    const git = async (...args: string[]) => (await exec("git", ["-C", root, ...args], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } })).stdout.trim();
    await git("init", "-b", "main"); await git("config", "user.name", "Fixture"); await git("config", "user.email", "fixture@example.invalid");
    await writeFile(join(root, "deleted.txt"), "captured base\n"); await writeFile(join(root, "live.txt"), "before live\n");
    await git("add", "."); await git("commit", "-m", "base"); await git("branch", "target");
    await rm(join(root, "deleted.txt")); await writeFile(join(root, "live.txt"), "after live\n");
    const harness = experimental_createHostEntryHarness(hostEntry, { experimental_paths: { dataDir: join(directory, "data"), tempDir: join(directory, "scratch") } });
    cleanups.push(() => harness.experimental_dispose());
    const collector: Collector = {
      inspectRepository: (input, options) => harness.experimental_call("inspectRepository", input, options),
      inspectComparison: (input, options) => harness.experimental_call("inspectComparison", input, options),
      captureComparison: (input, options) => harness.experimental_call("captureComparison", input, options),
      readCapture: (input, options) => harness.experimental_call("readCapture", input, options),
      validateCapture: (input, options) => harness.experimental_call("validateCapture", input, options),
      validateEvidence: (input, options) => harness.experimental_call("validateEvidence", input, options),
      readEvidence: (input, options) => harness.experimental_call("readEvidence", input, options),
      releaseCapture: (input, options) => harness.experimental_call("releaseCapture", input, options),
    };
    const options = { hostId: "selected-host", signal };
    const metadata = value(await collector.inspectComparison({ schemaVersion: 1, rootPath: root, selectedRef: "refs/heads/target" }, options));
    const capture = value(await collector.captureComparison({ schemaVersion: 1, rootPath: root, selectedRef: metadata.selectedRef, expectedMetadata: metadata, limits: DEFAULT_COLLECTION_LIMITS }, options));
    const comparison = comparisonIdentitySchema.parse({ schemaVersion: 1, environmentId: "selected-environment", hostId: "selected-host", repositoryId: "selected-repository", capture });
    const requests = [
      { schemaVersion: 1 as const, evidenceId: "deleted", path: "deleted.txt", side: "base" as const, digest: hash("captured base\n"),
        range: { start: 1, end: 1 }, role: "observation" as const, relationship: { kind: "changed" as const, pathId: capture.manifest.files.find((file) => file.path === "deleted.txt")!.pathId } },
      { schemaVersion: 1 as const, evidenceId: "live", path: "live.txt", side: "final" as const, digest: hash("after live\n"),
        range: { start: 1, end: 1 }, role: "observation" as const, relationship: { kind: "changed" as const, pathId: capture.manifest.files.find((file) => file.path === "live.txt")!.pathId } },
    ];
    const validations = value(await collector.validateEvidence({ schemaVersion: 1, captureId: capture.captureId, references: requests }, options)).results;
    const evidence = validations.map((validation) => {
      if (validation.state !== "validated") throw new Error("Expected actual validated source evidence");
      return validation.evidence;
    });
    const report = reportFor(comparison, evidence); const f = fixture([], collector); const adapter = createComparisonAdapter(f.bb, collector);
    await collector.releaseCapture({ schemaVersion: 1, captureId: capture.captureId }, options); await writeFile(join(root, "deleted.txt"), "unrelated current source\n");
    expect(value(await adapter.getEvidence(report, evidence[0]!, signal))).toMatchObject({ state: "available", source: "verified_base", text: "captured base\n" });
    expect(value(await adapter.getEvidence(report, evidence[1]!, signal))).toMatchObject({ state: "available", source: "verified_final", text: "after live\n" });
    await chmod(join(root, "live.txt"), 0o755);
    expect(value(await adapter.getEvidence(report, evidence[1]!, signal))).toMatchObject({ state: "unavailable", currentNavigation: { label: "Current source" } });
    await chmod(join(root, "live.txt"), 0o644); await writeFile(join(root, "live.txt"), "newer live\n");
    expect(value(await adapter.getEvidence(report, evidence[1]!, signal))).toMatchObject({ state: "unavailable", message: "Captured source is no longer available" });
  });
});

describe("environment-owned native repository discovery", () => {
  it("preserves native empty main labels and validated repository choices without canonicalizing or substituting paths", async () => {
    const f = fixture([]);
    const repositories: DiscoveredRepository[] = [
      { label: "", rootPath: "/workspace/symlink", source: "main" },
      { label: "Дополнительный 🌍", rootPath: "/workspace/folder with spaces", source: "folder" },
      { label: "Windows repository", rootPath: "C:\\work\\repository", source: "discovered" },
    ];
    f.state.override = () => ({ repos: repositories });
    expect(value(await discoverRepositories(f.bb, "selected-environment", signal))).toEqual(repositories);
    expect(f.state.calls.map((call) => ({ pluginId: call.pluginId, method: call.method, input: call.input }))).toEqual([
      { pluginId: "bb--git", method: "repos", input: { environmentId: "selected-environment" } },
    ]);
  });

  it("preserves empty discovery without falling back to an environment or project path", async () => {
    const f = fixture([]);
    f.state.override = () => ({ repos: [] });
    expect(value(await discoverRepositories(f.bb, "selected-environment", signal))).toEqual([]);
    expect(f.state.calls.map((call) => call.method)).toEqual(["repos"]);
  });

  it("returns typed unavailability when native Git cannot discover repositories", async () => {
    const f = fixture([]);
    f.state.override = () => { throw new Error("Native Git is disabled or the owning host is disconnected"); };
    expect(await discoverRepositories(f.bb, "selected-environment", signal)).toMatchObject({
      status: "error", error: { code: "native_unavailable", message: expect.any(String) },
    });
    expect(f.state.calls.map((call) => call.method)).toEqual(["repos"]);
  });

  it.each([
    ["missing repos", {}],
    ["unknown response field", { repos: [], unexpected: true }],
    ["unknown repository field", { repos: [{ label: "Repository", rootPath: "/repo", source: "main", error: null }] }],
    ["invalid source", { repos: [{ label: "Repository", rootPath: "/repo", source: "project" }] }],
    ["empty root", { repos: [{ label: "Repository", rootPath: "", source: "main" }] }],
    ["relative root", { repos: [{ label: "Repository", rootPath: "relative/repository", source: "main" }] }],
    ["NUL root", { repos: [{ label: "Repository", rootPath: "/repo\0outside", source: "main" }] }],
    ["oversized UTF8 label", { repos: [{ label: "é".repeat(513), rootPath: "/repo", source: "main" }] }],
    ["oversized root", { repos: [{ label: "Repository", rootPath: `/${"é".repeat(2048)}`, source: "main" }] }],
    ["invented availability envelope", { outcome: "unavailable", repos: [] }],
  ])("rejects %s without returning partial or fallback repository choices", async (_name, response) => {
    const f = fixture([]);
    f.state.override = () => response;
    expect(await discoverRepositories(f.bb, "selected-environment", signal)).toMatchObject({
      status: "error", error: { code: "native_incompatible" },
    });
  });

  it("rejects repository-count overflow instead of silently truncating choices", async () => {
    const f = fixture([]);
    f.state.override = () => ({ repos: Array.from({ length: LIMITS.manifestEntries + 1 }, (_, index) => ({
      label: `Repository ${index}`, rootPath: `/workspace/repo-${index}`, source: "discovered",
    })) });
    expect(await discoverRepositories(f.bb, "selected-environment", signal)).toMatchObject({
      status: "error", error: { code: "native_incompatible" },
    });
  });

  it("bounds serialized repository metadata separately from individual labels and paths", async () => {
    const f = fixture([]);
    f.state.override = () => ({ repos: Array.from({ length: 4000 }, (_, index) => ({
      label: "x".repeat(600), rootPath: `/workspace/${"y".repeat(600)}-${index}`, source: "discovered",
    })) });
    expect(await discoverRepositories(f.bb, "selected-environment", signal)).toMatchObject({
      status: "error", error: { code: "native_incompatible" },
    });
  });

  it.each(["", "environment with spaces", "../environment", "e".repeat(201)])("rejects invalid environment %j before native discovery", async (environmentId) => {
    const f = fixture([]);
    expect(await discoverRepositories(f.bb, environmentId, signal)).toMatchObject({ status: "error", error: { code: "invalid_selection" } });
    expect(f.state.calls).toEqual([]);
  });

  it("honors cancellation before discovery without making a native call", async () => {
    const f = fixture([]); const controller = new AbortController(); controller.abort();
    expect(await discoverRepositories(f.bb, "selected-environment", controller.signal)).toMatchObject({ status: "error", error: { code: "canceled" } });
    expect(f.state.calls).toEqual([]);
  });

  it("does not release discovered choices when cancellation arrives during the native call", async () => {
    const f = fixture([]); const controller = new AbortController();
    f.state.override = (call) => {
      expect(call.signal).toBe(controller.signal);
      controller.abort();
      return { repos: [{ label: "Repository", rootPath: "/repo", source: "main" }] };
    };
    expect(await discoverRepositories(f.bb, "selected-environment", controller.signal)).toMatchObject({ status: "error", error: { code: "canceled" } });
    expect(f.state.calls.map((call) => call.method)).toEqual(["repos"]);
  });
});
