import { createHash, randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, readlink, realpath, mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { dirname, join, relative, isAbsolute, basename } from "node:path";
import {
  experimental_defineHostEntry, experimental_killProcessesWithCwdUnder,
  type ExperimentalHostRpcContext, type ExperimentalHostWorkerLease,
} from "@get-bb/plugin-sdk/host";
import {
  hostContract, LIMITS, captureSchema, capturedRevisionSchema, evidenceMetadataSchema, relativePathSchema, branchChoiceSchema, textItemSchema, serializedBytes,
  type Capture, type CapturedFile, type CapturedRevision, type CollectionLimits, type ComparisonMetadata,
  type EvidenceMetadata, type EvidenceRequest, type EvidenceValidation, type HostInput, type HostOutput,
  type Manifest, type Outcome, type ReviewError, type TextItem, type EvidencePreview,
} from "./contract.js";

type Context = ExperimentalHostRpcContext;
type Mode = CapturedRevision["base"]["mode"];
type Reason = CapturedFile["omissionReasons"][number];
type Material = { mode: Mode; digest: string | null; size: number; text: string | null; reason: Reason | null; oid?: string };
type Candidate = { path: string; oid: string | null; mode: Mode; indexedMode: Mode; indexedOid: string | null; origin: "tracked" | "untracked" };
type Snapshot = { manifest: Manifest; items: TextItem[]; fingerprint: string };
type Retained = {
  capture: Capture; directory: string; lease: ExperimentalHostWorkerLease;
  evidence: Map<string, EvidenceMetadata>; cleanup?: Promise<void>; registration?: Promise<void>;
};
const retained = new Map<string, Retained>();
const children = new Set<ChildProcess>();
const inFlight = new Set<Promise<unknown>>();
const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const lines = (text: string) => {
  if (!text.length) return 0;
  let count = text.endsWith("\n") ? 0 : 1;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) count++;
  return count;
};
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const ok = <T>(value: T): Outcome<T> => ({ schemaVersion: 1, status: "ok", value });
const absent = (): Material => ({ mode: null, digest: null, size: 0, text: null, reason: null });
class Failure extends Error {
  constructor(readonly code: ReviewError["code"], message: string, readonly retryable = false) { super(message); }
}
const failure = (error: unknown): Outcome<never> => ({
  schemaVersion: 1, status: "error", error: {
    schemaVersion: 1, code: error instanceof Failure ? error.code : "repository_unavailable",
    message: error instanceof Failure ? error.message : "Repository operation failed",
    retryable: error instanceof Failure && error.retryable,
  },
});
const signalFor = (context: Context) => AbortSignal.any([context.signal, context.lifecycle.signal]);
function check(signal: AbortSignal) { if (signal.aborted) throw new Failure("canceled", "Collection canceled"); }
function environment() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
  return {
    ...env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_LITERAL_PATHSPECS: "1",
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_NO_LAZY_FETCH: "1",
    GIT_NO_REPLACE_OBJECTS: "1", GIT_ATTR_NOSYSTEM: "1", LC_ALL: "C",
  };
}
async function git(root: string, args: string[], signal: AbortSignal, maxBytes = LIMITS.manifestBytes * 2, truncate = false): Promise<{ data: Buffer; truncated: boolean }> {
  check(signal);
  const { promise, resolve, reject } = Promise.withResolvers<{ data: Buffer; truncated: boolean }>();
  // These plumbing commands never compare working files through Git's conversion machinery.
  const child = spawn("git", [
    "--no-optional-locks", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
    "-c", "gc.auto=0", "-c", "maintenance.auto=false", "-c", "diff.external=",
    "-C", root, ...args,
  ], { env: environment(), stdio: ["ignore", "pipe", "pipe"] });
  children.add(child);
  const chunks: Buffer[] = [];
  let size = 0; let clipped = false; let timedOut = false; let settled = false;
  const kill = () => { child.kill("SIGKILL"); };
  const timeout = setTimeout(() => { timedOut = true; kill(); }, 30_000);
  signal.addEventListener("abort", kill, { once: true });
  if (signal.aborted) kill();
  child.stdout.on("data", (chunk: Buffer) => {
    if (clipped) return;
    const available = maxBytes - size;
    if (chunk.length > available) {
      if (available > 0) chunks.push(chunk.subarray(0, available));
      size = maxBytes; clipped = true; kill();
    } else { chunks.push(chunk); size += chunk.length; }
  });
  child.stderr.resume();
  const finish = (error?: Error, code?: number | null) => {
    if (settled) return;
    settled = true; clearTimeout(timeout); signal.removeEventListener("abort", kill); children.delete(child);
    if (signal.aborted) reject(new Failure("canceled", "Collection canceled"));
    else if (timedOut) reject(new Failure("repository_unavailable", "Git metadata read timed out", true));
    else if (clipped && !truncate) reject(new Failure("limit_exceeded", "Git metadata exceeds the collection bound"));
    else if (error || (code !== 0 && !clipped)) reject(new Failure("repository_unavailable", "Git metadata is unavailable"));
    else resolve({ data: Buffer.concat(chunks, size), truncated: clipped });
  };
  child.once("error", (error) => finish(error));
  child.once("close", (code) => finish(undefined, code));
  return await promise;
}
function utf8(buffer: Buffer) {
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer); }
  catch { throw new Failure("capture_inconsistent", "Git metadata contains an unsupported non-UTF-8 path"); }
}
async function textGit(root: string, args: string[], signal: AbortSignal) { return utf8((await git(root, args, signal)).data).trim(); }
async function canonical(root: string, signal: AbortSignal) {
  try {
    // Remove only Git's terminating LF; repository names can contain whitespace.
    const output = utf8((await git(root, ["rev-parse", "--show-toplevel"], signal)).data);
    return await realpath(output.replace(/\n$/, ""));
  } catch (error) {
    if (signal.aborted) throw error;
    throw new Failure("repository_unavailable", "Selected repository is unavailable");
  }
}
async function resolveMetadata(rootPath: string, selectedRef: string, signal: AbortSignal): Promise<ComparisonMetadata> {
  const root = await canonical(rootPath, signal);
  const resolve = async (ref: string, code: "missing_ref" | "unborn_head") => {
    try { return await textGit(root, ["rev-parse", "--verify", `${ref}^{commit}`], signal); }
    catch (error) {
      if (signal.aborted) throw error;
      throw new Failure(code, code === "missing_ref" ? "Selected branch no longer exists" : "Repository HEAD has no commit");
    }
  };
  const targetCommit = await resolve(selectedRef, "missing_ref");
  const headCommit = await resolve("HEAD", "unborn_head");
  let bases: string[];
  try { bases = (await textGit(root, ["merge-base", "--all", headCommit, targetCommit], signal)).split("\n").filter(Boolean); }
  catch (error) { if (signal.aborted) throw error; throw new Failure("missing_merge_base", "Selected branch has no merge base with HEAD"); }
  if (bases.length !== 1) throw new Failure(bases.length ? "ambiguous_merge_base" : "missing_merge_base", "Comparison requires one unique merge base");
  try {
    if (targetCommit !== await resolve(selectedRef, "missing_ref") || headCommit !== await resolve("HEAD", "unborn_head")) {
      throw new Failure("comparison_changed", "Comparison identity changed during preflight", true);
    }
  } catch (error) {
    if (error instanceof Failure && ["missing_ref", "unborn_head"].includes(error.code)) {
      throw new Failure("comparison_changed", "Comparison identity disappeared during preflight", true);
    }
    throw error;
  }
  return { schemaVersion: 1, repositoryRoot: root, selectedRef, targetCommit, headCommit, mergeBaseCommit: bases[0]! };
}
async function admitted(input: HostInput<"captureComparison">, signal: AbortSignal) {
  let metadata: ComparisonMetadata;
  try { metadata = await resolveMetadata(input.rootPath, input.selectedRef, signal); }
  catch (error) {
    if (error instanceof Failure && ["missing_ref", "unborn_head", "missing_merge_base", "ambiguous_merge_base"].includes(error.code)) {
      throw new Failure("comparison_changed", "Consented comparison basis is no longer available", true);
    }
    throw error;
  }
  if (!same(metadata, input.expectedMetadata)) throw new Failure("comparison_changed", "Comparison differs from consented metadata", true);
  return metadata;
}
function decode(buffer: Buffer): Pick<Material, "text" | "reason"> {
  if (buffer.includes(0)) return { text: null, reason: "binary" };
  try { return { text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer), reason: null }; }
  catch { return { text: null, reason: "invalid_encoding" }; }
}
const within = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith("../"));
};
async function safePath(root: string, path: string) {
  if (!relativePathSchema.safeParse(path).success) throw new Failure("invalid_evidence", "Invalid repository-relative path");
  const absolute = join(root, path);
  if (!within(root, absolute)) throw new Failure("invalid_evidence", "Path escapes repository");
  let current = root;
  for (const component of path.split("/").slice(0, -1)) {
    current = join(current, component);
    try {
      if (!(await lstat(current)).isDirectory()) throw new Failure("invalid_evidence", "Path crosses a symlink or non-directory");
    } catch (error) {
      if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
      throw error;
    }
  }
  return absolute;
}
async function finalMaterial(
  root: string, path: string, indexedMode: Mode, limit: number, signal: AbortSignal,
  objectFormat: "sha1" | "sha256", indexedOid: string | null = null, hashOversized = true, blockedIsAbsent = false,
): Promise<Material> {
  check(signal);
  let absolute: string | null;
  try { absolute = await safePath(root, path); }
  catch (error) {
    if (blockedIsAbsent && error instanceof Failure && error.code === "invalid_evidence") return absent();
    throw error;
  }
  const missing = () => indexedMode === "160000" && indexedOid
    ? { mode: "160000" as const, digest: digest(indexedOid), size: indexedOid.length, oid: indexedOid, text: null, reason: "submodule" as const }
    : absent();
  if (!absolute) return missing();
  let stat;
  try { stat = await lstat(absolute); }
  catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return missing();
    throw error;
  }
  if (stat.isSymbolicLink()) {
    const bytes = await readlink(absolute, { encoding: "buffer" });
    check(signal);
    return {
      mode: "120000", digest: digest(bytes), size: bytes.length,
      oid: createHash(objectFormat).update(`blob ${bytes.length}\0`).update(bytes).digest("hex"),
      ...(bytes.length > limit ? { text: null, reason: "item_byte_limit" as const } : decode(bytes)),
    };
  }
  if (indexedMode === "160000" && stat.isDirectory()) {
    // An uninitialized gitlink directory must not inherit the enclosing repository's HEAD.
    const nestedRoot = await canonical(absolute, signal);
    const oid = nestedRoot === await realpath(absolute)
      ? await textGit(absolute, ["rev-parse", "--verify", "HEAD"], signal) : indexedOid;
    if (!oid) return { mode: "160000", digest: null, size: 0, text: null, reason: "unavailable" };
    return { mode: "160000", digest: digest(oid), size: oid.length, oid, text: null, reason: "submodule" };
  }
  if (stat.isDirectory()) return absent(); // A tracked file replaced by a directory is a deletion plus child additions.
  if (!stat.isFile()) return { mode: indexedMode ?? "100644", digest: null, size: 0, text: null, reason: "unsupported_type" };
  const handle = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const initial = await handle.stat();
    if (!initial.isFile() || initial.dev !== stat.dev || initial.ino !== stat.ino) throw new Failure("capture_inconsistent", "File type changed during collection", true);
    const mode: Mode = (initial.mode & 0o111) !== 0 ? "100755" : "100644";
    if (initial.size > limit && !hashOversized) return { mode, digest: null, size: initial.size, text: null, reason: "item_byte_limit" };
    const hash = createHash("sha256");
    const objectHash = createHash(objectFormat).update(`blob ${initial.size}\0`);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false, highWaterMark: 64 * 1024, start: 0, end: initial.size })) {
      check(signal);
      const bytes = chunk as Buffer;
      hash.update(bytes); objectHash.update(bytes); size += bytes.length;
      if (initial.size <= limit && size <= limit) chunks.push(bytes);
    }
    const after = await handle.stat();
    const current = await lstat(absolute);
    if (initial.size !== size || initial.mode !== after.mode || initial.mtimeMs !== after.mtimeMs ||
      initial.ctimeMs !== after.ctimeMs || initial.ino !== current.ino || initial.dev !== current.dev ||
      initial.mode !== current.mode || initial.ctimeMs !== current.ctimeMs) {
      throw new Failure("capture_inconsistent", "File changed during collection", true);
    }
    return {
      mode, digest: hash.digest("hex"), size, oid: objectHash.digest("hex"),
      ...(size > limit ? { text: null, reason: "item_byte_limit" as const } : decode(Buffer.concat(chunks, size))),
    };
  } finally { await handle.close(); }
}
async function baseMaterial(root: string, oid: string | null, mode: Mode, limit: number, signal: AbortSignal): Promise<Material> {
  if (!oid || !mode) return absent();
  if (mode === "160000") return { mode, digest: digest(oid), size: oid.length, oid, text: null, reason: "submodule" };
  const size = Number(await textGit(root, ["cat-file", "-s", oid], signal));
  if (!Number.isSafeInteger(size) || size < 0) throw new Failure("capture_inconsistent", "Invalid Git blob size");
  if (size > limit) return { mode, digest: null, size, oid, text: null, reason: "item_byte_limit" };
  const bytes = (await git(root, ["cat-file", "blob", oid], signal, limit)).data;
  if (size !== bytes.length) throw new Failure("capture_inconsistent", "Git blob size changed");
  return { mode, digest: digest(bytes), size, oid, ...decode(bytes) };
}
function records(output: { data: Buffer; truncated: boolean }, separator = "\0") {
  // Drop only the incomplete trailing record when a process hits its output bound.
  const boundary = output.data.lastIndexOf(separator);
  if (boundary < 0) return [];
  return utf8(output.data.subarray(0, boundary)).split(separator).filter(Boolean);
}
function modeOf(value: string): Mode {
  if (["100644", "100755", "120000", "160000"].includes(value)) return value as Mode;
  throw new Failure("capture_inconsistent", "Unsupported Git entry mode");
}
async function baseAt(root: string, commit: string, path: string, limit: number, signal: AbortSignal) {
  const output = await git(root, ["ls-tree", "-z", commit, "--", path], signal);
  for (const record of records(output)) {
    const match = /^(\d+) (blob|commit) ([a-f0-9]+)\t([\s\S]*)$/.exec(record);
    if (match?.[4] === path) return baseMaterial(root, match[3]!, modeOf(match[1]!), limit, signal);
  }
  return absent();
}
async function candidates(metadata: ComparisonMetadata, signal: AbortSignal) {
  const root = metadata.repositoryRoot;
  const conflicts = await git(root, ["ls-files", "--unmerged", "-z"], signal, 1, true);
  if (conflicts.data.length) throw new Failure("unresolved_conflicts", "Resolve index conflicts before review");
  const base = await git(root, ["ls-tree", "-r", "-z", metadata.mergeBaseCommit], signal, LIMITS.manifestBytes * 2, true);
  const index = await git(root, ["ls-files", "--stage", "-z"], signal, LIMITS.manifestBytes * 2, true);
  const others = await git(root, ["ls-files", "--others", "--exclude-standard", "-z"], signal, LIMITS.manifestBytes, true);
  const entries = new Map<string, Candidate>();
  const ensure = (path: string) => {
    if (!relativePathSchema.safeParse(path).success) throw new Failure("capture_inconsistent", "Unsupported repository path");
    let candidate = entries.get(path);
    if (!candidate) {
      candidate = { path, oid: null, mode: null, indexedMode: null, indexedOid: null, origin: "tracked" };
      entries.set(path, candidate);
    }
    return candidate;
  };
  for (const record of records(base)) {
    const match = /^(\d+) (?:blob|commit) ([a-f0-9]+)\t([\s\S]*)$/.exec(record);
    if (!match) throw new Failure("capture_inconsistent", "Invalid Git tree metadata");
    const candidate = ensure(match[3]!); candidate.mode = modeOf(match[1]!); candidate.oid = match[2]!;
  }
  for (const record of records(index)) {
    const match = /^(\d+) ([a-f0-9]+) (\d)\t([\s\S]*)$/.exec(record);
    if (!match) throw new Failure("capture_inconsistent", "Invalid Git index metadata");
    if (match[3] !== "0") throw new Failure("unresolved_conflicts", "Index changed to an unresolved conflict");
    const candidate = ensure(match[4]!); candidate.indexedMode = modeOf(match[1]!); candidate.indexedOid = match[2]!;
  }
  for (const path of records(others)) if (!entries.has(path)) ensure(path).origin = "untracked";
  const sorted = [...entries.values()].sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  return { entries: sorted, truncated: base.truncated || index.truncated || others.truncated };
}
function side(material: Material): CapturedRevision["base"] {
  if (!material.mode) return { mode: null, content: { state: "absent" } };
  if (material.reason) return { mode: material.mode, content: { state: "omitted", reason: material.reason, digest: material.digest, byteLength: material.size } };
  return { mode: material.mode, content: { state: "present", digest: material.digest!, byteLength: material.size } };
}
function fingerprint(revision: CapturedRevision) { return digest(JSON.stringify(capturedRevisionSchema.parse(revision))); }
function pairRenames(manifest: Manifest, items: TextItem[], objectIds: Map<string, { base?: string; final?: string }>) {
  const deletions = new Map<string, CapturedFile[]>();
  const deletedFiles: CapturedFile[] = [];
  for (const file of manifest.files) {
    const oid = objectIds.get(file.pathId)?.base;
    if (file.changeKind === "deleted" && oid) {
      const key = `${file.revision.base.mode?.slice(0, 2)}:${oid}`;
      const matches = deletions.get(key) ?? [];
      matches.push(file); deletions.set(key, matches); deletedFiles.push(file);
    }
  }
  if (!deletedFiles.length || !manifest.files.some((file) => file.changeKind === "added")) return;
  // Similarity uses only bounded admitted text. Index history never determines final-result rename identity.
  const signatures = new Map<string, { weights: Map<string, { count: number; bytes: number }>; bytes: number }>();
  for (const item of items) {
    const weights = new Map<string, { count: number; bytes: number }>();
    for (const line of item.text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
      const existing = weights.get(line);
      if (existing) existing.count++;
      else weights.set(line, { count: 1, bytes: Buffer.byteLength(line) });
    }
    signatures.set(`${item.pathId}-${item.side}`, { weights, bytes: item.byteLength });
  }
  const removed = new Set<string>();
  for (const file of manifest.files) {
    const oid = objectIds.get(file.pathId)?.final;
    if (file.changeKind !== "added" || !oid) continue;
    const matches = deletions.get(`${file.revision.final.mode?.slice(0, 2)}:${oid}`);
    while (matches?.length && removed.has(matches[0]!.pathId)) matches.shift();
    let old = matches?.shift();
    const final = signatures.get(`${file.pathId}-final`);
    if (!old && final?.bytes) {
      let best = 0.5;
      for (const candidate of deletedFiles) {
        if (removed.has(candidate.pathId) || candidate.revision.base.mode?.slice(0, 2) !== file.revision.final.mode?.slice(0, 2)) continue;
        const base = signatures.get(`${candidate.pathId}-base`);
        if (!base?.bytes) continue;
        let commonBytes = 0;
        for (const [line, weight] of base.weights) {
          commonBytes += Math.min(weight.count, final.weights.get(line)?.count ?? 0) * weight.bytes;
        }
        const score = commonBytes / Math.max(base.bytes, final.bytes);
        if (score >= best && (!old || score > best)) { old = candidate; best = score; }
      }
    }
    if (!old) continue;
    removed.add(old.pathId); file.changeKind = "renamed"; file.previousPath = old.path;
    file.revision.oldPath = old.path; file.revision.base = old.revision.base;
    file.omissionReasons = [...new Set([...old.omissionReasons, ...file.omissionReasons])];
    for (const item of items) if (item.pathId === old.pathId) {
      item.pathId = file.pathId; item.path = old.path; file.textItemIds.push(item.itemId);
    }
    file.revisionFingerprint = fingerprint(file.revision);
  }
  manifest.files = manifest.files.filter((file) => !removed.has(file.pathId));
  const itemMap = new Map(items.map((item) => [item.itemId, item]));
  const ordered: TextItem[] = [];
  manifest.files.forEach((file, index) => {
    file.pathId = `p${index.toString(36)}`;
    file.textItemIds = file.textItemIds.map((id) => {
      const item = itemMap.get(id)!;
      item.pathId = file.pathId; item.itemId = `${file.pathId}-${item.side}`;
      ordered.push(item); return item.itemId;
    });
  });
  items.splice(0, items.length, ...ordered);
}
async function collect(metadata: ComparisonMetadata, limits: CollectionLimits, signal: AbortSignal): Promise<Snapshot> {
  const enumeration = await candidates(metadata, signal);
  const manifest: Manifest = { schemaVersion: 1, files: [], completeness: "complete", remainingCount: 0, limitsReached: [] };
  const items: TextItem[] = [];
  const objectIds = new Map<string, { base?: string; final?: string }>();
  let totalBytes = 0; let admittedFiles = 0; let fileMetadataBytes = 0;
  let textStopped: "initial_file_limit" | "initial_text_limit" | null = null;
  const mark = (reason: Reason) => { if (!manifest.limitsReached.includes(reason)) manifest.limitsReached.push(reason); };
  const stop = (reason: "manifest_entry_limit" | "manifest_byte_limit") => {
    mark(reason); manifest.completeness = "incomplete"; manifest.remainingCount = null;
    while (manifest.files.length && serializedBytes(manifest) > limits.manifestBytes) {
      const removed = manifest.files.pop()!;
      for (let index = items.length - 1; index >= 0; index--) {
        if (items[index]!.pathId === removed.pathId) items.splice(index, 1);
      }
    }
  };
  const objectFormat = metadata.headCommit.length === 64 ? "sha256" : "sha1";
  for (const candidate of enumeration.entries) {
    check(signal);
    const final = await finalMaterial(metadata.repositoryRoot, candidate.path, candidate.indexedMode ?? candidate.mode,
      limits.textItemBytes, signal, objectFormat, candidate.indexedOid, true, true);
    if (!candidate.mode && !final.mode) continue;
    const contentEqual = candidate.oid !== null && candidate.oid === final.oid;
    if (candidate.mode === final.mode && contentEqual) continue;
    if (manifest.files.length === limits.manifestEntries) { stop("manifest_entry_limit"); break; }
    const base = await baseMaterial(metadata.repositoryRoot, candidate.oid, candidate.mode, limits.textItemBytes, signal);
    const pathId = `p${manifest.files.length.toString(36)}`;
    const revision = capturedRevisionSchema.parse({
      schemaVersion: 1, oldPath: base.mode ? candidate.path : null, newPath: final.mode ? candidate.path : null,
      base: side(base), final: side(final),
    });
    const file: CapturedFile = {
      schemaVersion: 1, pathId, path: candidate.path, previousPath: null,
      changeKind: !base.mode ? "added" : !final.mode ? "deleted"
        : base.mode.slice(0, 2) !== final.mode.slice(0, 2) ? "type_changed"
        : contentEqual && base.mode !== final.mode ? "mode_changed" : "modified",
      binary: base.reason === "binary" || final.reason === "binary", origin: candidate.origin,
      revision, revisionFingerprint: "", textItemIds: [], omissionReasons: [],
    };
    const pending: TextItem[] = [];
    let pendingBytes = 0;
    for (const [which, material] of [["base", base], ["final", final]] as const) {
      if (!material.mode) continue;
      let reason = material.reason;
      if (material.text !== null) {
        if (!textStopped && admittedFiles >= limits.initialFiles) textStopped = "initial_file_limit";
        if (!textStopped && totalBytes + pendingBytes + material.size > limits.initialTextBytes) textStopped = "initial_text_limit";
        if (textStopped) reason = textStopped;
        else {
          pending.push({
            schemaVersion: 1, itemId: `${pathId}-${which}`, pathId, path: candidate.path,
            kind: "source", side: which, digest: material.digest!, text: material.text,
            byteLength: material.size, lineCount: lines(material.text), complete: true,
          });
          pendingBytes += material.size;
        }
      }
      if (reason) {
        if (!file.omissionReasons.includes(reason)) file.omissionReasons.push(reason);
        if (["initial_file_limit", "initial_text_limit", "item_byte_limit"].includes(reason)) mark(reason);
        revision[which].content = { state: "omitted", reason, digest: material.digest, byteLength: material.size };
      }
    }
    file.revisionFingerprint = fingerprint(revision);
    file.textItemIds = pending.map((item) => item.itemId);
    const fileBytes = serializedBytes(file) + (manifest.files.length ? 1 : 0);
    if (fileMetadataBytes + fileBytes + serializedBytes({ ...manifest, files: [] }) > limits.manifestBytes) {
      stop("manifest_byte_limit"); break;
    }
    manifest.files.push(file); items.push(...pending);
    objectIds.set(pathId, { base: base.oid, final: final.oid });
    fileMetadataBytes += fileBytes; totalBytes += pendingBytes;
    if (pending.length) admittedFiles++;
  }
  pairRenames(manifest, items, objectIds);
  if (enumeration.truncated) stop("manifest_byte_limit");
  if (serializedBytes(manifest) > limits.manifestBytes) throw new Failure("limit_exceeded", "Manifest budget cannot hold collection metadata");
  return { manifest, items, fingerprint: digest(JSON.stringify({ comparison: metadata, manifest })) };
}
function cleanup(record: Retained, terminate = true) {
  record.cleanup ??= (async () => {
    try {
      if (terminate) await experimental_killProcessesWithCwdUnder({ directories: [record.directory] });
    } finally {
      try { await rm(record.directory, { recursive: true, force: true }); }
      finally { await record.lease.dispose(); }
    }
  })();
  return record.cleanup;
}
function requireCapture(id: string) {
  const record = retained.get(id);
  if (!record) throw new Failure("capture_unavailable", "Capture is no longer available");
  return record;
}
async function readBounded(path: string, maximum: number, signal: AbortSignal) {
  check(signal);
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maximum) throw new Failure("capture_inconsistent", "Retained source exceeds its item bound");
    const bytes = Buffer.alloc(stat.size + 1);
    let size = 0;
    while (size < bytes.length) {
      check(signal);
      const result = await handle.read(bytes, size, bytes.length - size, null);
      if (!result.bytesRead) break;
      size += result.bytesRead;
    }
    if (size !== stat.size) throw new Failure("capture_inconsistent", "Retained source changed during retrieval");
    check(signal); return bytes.subarray(0, size);
  } finally { await handle.close(); }
}
async function readItem(record: Retained, id: string, signal: AbortSignal) {
  check(signal);
  const file = record.capture.manifest.files.find((file) => file.textItemIds.includes(id));
  if (!file) throw new Failure("not_found", "Text item was not admitted to this capture");
  let raw: unknown;
  try { raw = JSON.parse(utf8(await readBounded(join(record.directory, `${id}.json`), LIMITS.textItemBytes * 6 + 32 * 1024, signal))); }
  catch (error) {
    if (signal.aborted || error instanceof Failure) throw error;
    if (!retained.has(record.capture.captureId)) throw new Failure("capture_unavailable", "Capture was released during retrieval");
    throw new Failure("capture_inconsistent", "Captured text item is invalid");
  }
  const parsed = textItemSchema.safeParse(raw);
  if (!parsed.success) throw new Failure("capture_inconsistent", "Captured text item is invalid");
  const item = parsed.data;
  const side = item.side === "comparison" ? null : file.revision[item.side];
  if (item.itemId !== id || item.pathId !== file.pathId || !side ||
    item.path !== (item.side === "base" ? file.revision.oldPath : file.revision.newPath) ||
    !("digest" in side.content) || side.content.digest !== item.digest ||
    digest(item.text) !== item.digest || lines(item.text) !== item.lineCount) {
    throw new Failure("digest_mismatch", "Captured text item differs from its manifest");
  }
  check(signal); requireCapture(record.capture.captureId); return item;
}
async function evidenceMaterial(comparison: ComparisonMetadata, reference: Pick<EvidenceRequest, "path" | "side">, signal: AbortSignal) {
  if (reference.side === "base") return baseAt(comparison.repositoryRoot, comparison.mergeBaseCommit, reference.path, LIMITS.textItemBytes, signal);
  const base = await baseAt(comparison.repositoryRoot, comparison.mergeBaseCommit, reference.path, 1, signal);
  return finalMaterial(comparison.repositoryRoot, reference.path, base.mode, LIMITS.textItemBytes, signal,
    comparison.headCommit.length === 64 ? "sha256" : "sha1", base.oid ?? null, false);
}
async function capturedMaterial(record: Retained, file: CapturedFile, reference: EvidenceRequest, signal: AbortSignal) {
  for (const id of file.textItemIds) {
    const item = await readItem(record, id, signal);
    if (item.side === reference.side) {
      return { mode: file.revision[reference.side].mode, digest: item.digest, size: item.byteLength, text: item.text, reason: null } satisfies Material;
    }
  }
  return evidenceMaterial(record.capture.comparison, reference, signal);
}
async function validateReferences(record: Retained, references: EvidenceRequest[], signal: AbortSignal): Promise<EvidenceValidation[]> {
  check(signal); requireCapture(record.capture.captureId);
  const results: EvidenceValidation[] = [];
  for (const reference of references) {
    try {
      check(signal);
      const relationship = reference.relationship;
      const file = relationship.kind === "changed"
        ? record.capture.manifest.files.find((file) => file.pathId === relationship.pathId) : undefined;
      if (reference.relationship.kind === "changed" &&
        (!file || reference.path !== (reference.side === "base" ? file.revision.oldPath : file.revision.newPath))) {
        throw new Failure("invalid_evidence", "Evidence does not belong to the captured revision");
      }
      let unchangedMaterial: Material | undefined;
      if (reference.relationship.kind === "unchanged") {
        if (reference.relationship.captureId !== record.capture.captureId ||
          record.capture.manifest.files.some((file) => file.path === reference.path || file.previousPath === reference.path)) {
          throw new Failure("invalid_evidence", "Unchanged evidence does not belong to this capture");
        }
        const base = await evidenceMaterial(record.capture.comparison, { ...reference, side: "base" }, signal);
        const final = await evidenceMaterial(record.capture.comparison, { ...reference, side: "final" }, signal);
        if (base.reason === "item_byte_limit" || final.reason === "item_byte_limit") {
          results.push({ schemaVersion: 1, state: "unavailable", evidenceId: reference.evidenceId, reason: "Source exceeds the evidence item bound" });
          continue;
        }
        if (!base.mode || base.mode !== final.mode || !base.digest || base.digest !== final.digest) {
          throw new Failure("invalid_evidence", "Unchanged evidence is not unchanged against the captured base");
        }
        unchangedMaterial = reference.side === "base" ? base : final;
      }
      const material = file ? await capturedMaterial(record, file, reference, signal)
        : unchangedMaterial ?? await evidenceMaterial(record.capture.comparison, reference, signal);
      if (!material.mode) throw new Failure("invalid_evidence", "Evidence source does not exist");
      if (material.reason === "binary" || material.reason === "invalid_encoding") throw new Failure("invalid_evidence", "Evidence cannot claim lines in non-text source");
      if (material.text === null) {
        results.push({ schemaVersion: 1, state: "unavailable", evidenceId: reference.evidenceId, reason: "Source exceeds the evidence item bound or has no available text" });
        continue;
      }
      if (material.digest !== reference.digest) throw new Failure("digest_mismatch", "Evidence digest differs from captured source");
      if (reference.range.end > lines(material.text)) throw new Failure("invalid_evidence", "Evidence line range exceeds source");
      if (file) {
        const captured = file.revision[reference.side];
        if (!("digest" in captured.content) || captured.content.digest !== reference.digest || captured.mode !== material.mode) {
          throw new Failure("digest_mismatch", "Evidence differs from captured revision");
        }
      }
      const evidence = evidenceMetadataSchema.parse({
        ...reference, captureId: record.capture.captureId, mode: material.mode, byteLength: material.size,
        lineCount: lines(material.text), validation: "validated", validatedAt: Date.now(), unavailableReason: null,
      });
      const existing = record.evidence.get(reference.evidenceId);
      if (existing && !same({ ...existing, validatedAt: 0 }, { ...evidence, validatedAt: 0 })) {
        throw new Failure("invalid_evidence", "Evidence identifier already describes another source");
      }
      if (!existing && record.evidence.size >= 1000) throw new Failure("limit_exceeded", "Capture evidence registration limit reached");
      check(signal); requireCapture(record.capture.captureId);
      if (!existing) await writeFile(join(record.directory, `e-${digest(reference.evidenceId)}.txt`), material.text, { mode: 0o600 });
      check(signal); requireCapture(record.capture.captureId);
      record.evidence.set(reference.evidenceId, existing ?? evidence);
      results.push({ schemaVersion: 1, state: "validated", evidence: existing ?? evidence });
    } catch (error) {
      if (signal.aborted) throw error;
      const outcome = failure(error);
      if (outcome.status === "error") results.push({ schemaVersion: 1, state: "rejected", evidenceId: reference.evidenceId, error: outcome.error });
    }
  }
  return results;
}
async function externalScratch(tempDir: string, root: string) {
  let current = tempDir;
  const suffix: string[] = [];
  for (;;) {
    try {
      const resolved = join(await realpath(current), ...suffix.reverse());
      if (within(root, resolved)) throw new Failure("invalid_state", "Capture scratch must be outside the reviewed worktree");
      return resolved;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      suffix.push(basename(current)); current = dirname(current);
    }
  }
}
function guarded<T>(action: () => Promise<T>): Promise<Outcome<T>> {
  const pending = (async () => { try { return ok(await action()); } catch (error) { return failure(error); } })();
  inFlight.add(pending);
  void pending.finally(() => inFlight.delete(pending));
  return pending;
}
async function prepared<T>(action: () => Promise<T>): Promise<Outcome<T>> {
  const result = await guarded(action);
  if (result.status === "error" && result.error.code === "canceled") throw new DOMException("Host call canceled", "AbortError");
  if (result.status === "error" && ![
    "invalid_selection", "missing_ref", "unborn_head", "missing_merge_base", "ambiguous_merge_base",
    "repository_unavailable", "comparison_changed",
  ].includes(result.error.code)) {
    return failure(new Failure("repository_unavailable", result.error.message));
  }
  return result;
}

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    inspectRepository: async (input, context): Promise<HostOutput<"inspectRepository">> => {
      const result = await prepared(async () => {
        const signal = signalFor(context);
        const repositoryRoot = await canonical(input.rootPath, signal);
        const objectFormat = await textGit(repositoryRoot, ["rev-parse", "--show-object-format"], signal);
        if (objectFormat !== "sha1" && objectFormat !== "sha256") throw new Failure("repository_unavailable", "Unsupported Git object format");
        const output = await git(repositoryRoot, [
          "for-each-ref", "--format=%(refname)", "--sort=refname",
          `--count=${LIMITS.manifestEntries + 1}`, "refs/heads/", "refs/remotes/",
        ], signal, LIMITS.manifestBytes, true);
        const refs = records(output, "\n");
        const branches: { ref: string; label: string; kind: "local" | "remote" }[] = [];
        let branchesTruncated = output.truncated || refs.length > LIMITS.manifestEntries;
        let bytes = serializedBytes({ schemaVersion: 1, repositoryRoot, objectFormat, branches: [], branchesTruncated: false });
        for (const ref of refs.slice(0, LIMITS.manifestEntries)) {
          const parsed = branchChoiceSchema.safeParse({
            ref, label: ref.replace(/^refs\/(heads|remotes)\//, ""),
            kind: ref.startsWith("refs/heads/") ? "local" : "remote",
          });
          if (!parsed.success) { branchesTruncated = true; continue; }
          const branchBytes = serializedBytes(parsed.data) + (branches.length ? 1 : 0);
          if (bytes + branchBytes > LIMITS.manifestBytes) { branchesTruncated = true; break; }
          branches.push(parsed.data); bytes += branchBytes;
        }
        return { schemaVersion: 1 as const, repositoryRoot, objectFormat, branches, branchesTruncated };
      });
      return result as HostOutput<"inspectRepository">;
    },
    inspectComparison: async (input, context) =>
      await prepared(() => resolveMetadata(input.rootPath, input.selectedRef, signalFor(context))) as HostOutput<"inspectComparison">,
    captureComparison: async (input, context) => await guarded(async () => {
      const signal = signalFor(context);
      const metadata = await admitted(input, signal);
      const first = await collect(metadata, input.limits, signal); await admitted(input, signal);
      const second = await collect(metadata, input.limits, signal); await admitted(input, signal);
      if (first.fingerprint !== second.fingerprint) throw new Failure("capture_inconsistent", "Working copy changed during capture", true);
      check(signal);
      const tempDir = await externalScratch(context.experimental_paths.tempDir, metadata.repositoryRoot);
      const lease = context.experimental_retainWorker();
      let directory: string | undefined;
      try {
        await mkdir(tempDir, { recursive: true });
        check(signal); directory = await mkdtemp(join(tempDir, "hand-review-"));
        const capture = captureSchema.parse({
          schemaVersion: 1, captureId: randomUUID(), comparison: metadata, capturedAt: Date.now(),
          fingerprint: first.fingerprint, manifest: first.manifest, limits: input.limits,
        });
        for (const item of first.items) {
          check(signal); await writeFile(join(directory, `${item.itemId}.json`), JSON.stringify(item), { mode: 0o600, flag: "wx" });
        }
        await admitted(input, signal); check(signal);
        retained.set(capture.captureId, { capture, directory, lease, evidence: new Map() });
        return capture;
      } catch (error) {
        if (directory) await cleanup({ directory, lease } as Retained);
        else await lease.dispose();
        throw error;
      }
    }),
    readCapture: async (input, context) => await guarded(async () => {
      const record = requireCapture(input.captureId);
      const signal = signalFor(context);
      const items: TextItem[] = [];
      for (const id of new Set(input.itemIds)) items.push(await readItem(record, id, signal));
      check(signal);
      return { schemaVersion: 1 as const, captureId: input.captureId, items };
    }),
    validateCapture: async (input, context) => await guarded(async () => {
      const record = requireCapture(input.captureId);
      const signal = signalFor(context);
      const metadata = await resolveMetadata(record.capture.comparison.repositoryRoot, record.capture.comparison.selectedRef, signal);
      if (!same(metadata, record.capture.comparison)) return {
        schemaVersion: 1 as const, state: "changed" as const,
        mismatches: [{ kind: "metadata" as const, path: null, message: "Comparison identity changed" }],
      };
      const snapshot = await collect(metadata, record.capture.limits, signal);
      if (snapshot.fingerprint !== record.capture.fingerprint) return {
        schemaVersion: 1 as const, state: "changed" as const,
        mismatches: [{ kind: "content" as const, path: null, message: "Comparison membership, modes, or content changed" }],
      };
      for (const evidence of record.evidence.values()) {
        const material = await evidenceMaterial(metadata,
          evidence.relationship.kind === "unchanged" ? { ...evidence, side: "final" } : evidence, signal);
        if (material.mode !== evidence.mode || material.digest !== evidence.digest || material.text === null) return {
          schemaVersion: 1 as const, state: "changed" as const,
          mismatches: [{ kind: "evidence" as const, path: evidence.path, message: "Registered source evidence changed" }],
        };
      }
      const after = await resolveMetadata(metadata.repositoryRoot, metadata.selectedRef, signal);
      if (!same(metadata, after)) return {
        schemaVersion: 1 as const, state: "changed" as const,
        mismatches: [{ kind: "metadata" as const, path: null, message: "Comparison changed during validation" }],
      };
      check(signal); requireCapture(input.captureId);
      return { schemaVersion: 1 as const, state: "matching" as const, fingerprint: snapshot.fingerprint };
    }),
    validateEvidence: async (input, context) => await guarded(async () => {
      const record = requireCapture(input.captureId);
      const signal = signalFor(context);
      const pending = (record.registration ?? Promise.resolve()).then(() => validateReferences(record, input.references, signal));
      record.registration = pending.then(() => undefined, () => undefined);
      return { schemaVersion: 1 as const, results: await pending };
    }),
    readEvidence: async (input, context) => await guarded(async () => {
      const signal = signalFor(context);
      check(signal);
      const evidence = input.evidence;
      const unavailable = (reason: string): EvidencePreview => ({
        schemaVersion: 1, state: "unavailable", reason, message: "Captured source is no longer available",
        currentNavigation: { path: evidence.path, label: "Current source" },
      });
      if (evidence.validation !== "validated") return unavailable("Evidence was not validated");
      if (await canonical(input.rootPath, signal) !== input.comparison.repositoryRoot) throw new Failure("invalid_evidence", "Evidence repository identity differs");
      if (evidence.relationship.kind === "unchanged" && evidence.relationship.captureId !== evidence.captureId) {
        throw new Failure("invalid_evidence", "Evidence capture relationship differs");
      }
      try {
        const active = retained.get(evidence.captureId);
        let material: Material;
        let source: "active_capture" | "verified_base" | "verified_final" = evidence.side === "base" ? "verified_base" : "verified_final";
        if (active) {
          if (!same(active.capture.comparison, input.comparison) || !same(active.evidence.get(evidence.evidenceId), evidence)) {
            throw new Failure("invalid_evidence", "Evidence does not match the active capture registration");
          }
          const bytes = await readBounded(join(active.directory, `e-${digest(evidence.evidenceId)}.txt`), LIMITS.textItemBytes, signal);
          material = { mode: evidence.mode, digest: digest(bytes), size: bytes.length, ...decode(bytes) };
          source = "active_capture";
        } else material = await evidenceMaterial(input.comparison, evidence, signal);
        if (material.mode !== evidence.mode || material.digest !== evidence.digest || material.size !== evidence.byteLength ||
          material.text === null || evidence.lineCount !== lines(material.text) || evidence.range.end > lines(material.text)) {
          return unavailable("Captured digest, mode, encoding, or range no longer matches");
        }
        return { schemaVersion: 1 as const, state: "available" as const, evidence, text: material.text, source };
      } catch (error) {
        if (signal.aborted) throw error;
        return unavailable("Captured source cannot be read safely");
      }
    }),
    releaseCapture: async (input, context) => await guarded(async () => {
      check(signalFor(context));
      const record = retained.get(input.captureId);
      if (!record) return { schemaVersion: 1 as const, released: false };
      retained.delete(input.captureId); await cleanup(record);
      return { schemaVersion: 1 as const, released: true };
    }),
  },
  dispose: async () => {
    for (const child of children) child.kill("SIGKILL");
    await Promise.allSettled([...inFlight]);
    const records = [...retained.values()]; retained.clear();
    try {
      if (records.length) await experimental_killProcessesWithCwdUnder({ directories: records.map((record) => record.directory) });
    } finally { await Promise.all(records.map((record) => cleanup(record, false))); }
  },
});
