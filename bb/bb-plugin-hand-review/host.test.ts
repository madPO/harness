import { afterEach, describe, expect, it, vi } from "vitest";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { experimental_trackChildProcesses } from "@get-bb/plugin-sdk/testing";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile, readFile, readlink, readdir, rm, rename, symlink, chmod, lstat } from "node:fs/promises";
import type * as FileSystem from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import entry from "./host.js";
import {
  DEFAULT_COLLECTION_LIMITS, LIMITS, capturedRevisionSchema, serializedBytes,
  type CollectionLimits, type Capture, type EvidenceRequest, type Outcome,
} from "./contract.js";
const hooks = vi.hoisted(() => ({
  beforeOpen: undefined as ((path: string) => Promise<void>) | undefined,
  afterWrite: undefined as ((path: string) => Promise<void>) | undefined,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FileSystem>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      await hooks.beforeOpen?.(String(args[0]));
      return actual.open(...args);
    },
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      await actual.writeFile(...args);
      await hooks.afterWrite?.(String(args[0]));
    },
  };
});

const exec = promisify(execFile);
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  hooks.beforeOpen = undefined; hooks.afterWrite = undefined;
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
function value<T>(outcome: Outcome<T>): T { if (outcome.status !== "ok") throw new Error(JSON.stringify(outcome.error)); return outcome.value; }
async function fixture(format: "sha1" | "sha256" = "sha1", initial = true) {
  const directory = await mkdtemp(join(tmpdir(), "hand-review-test-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, "repo"); await mkdir(root);
  const git = async (...args: string[]) => (await exec("git", ["-C", root, ...args], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_OPTIONAL_LOCKS: "0" } })).stdout.trim();
  await git("init", `--object-format=${format}`, "-b", "main"); await git("config", "user.name", "Fixture"); await git("config", "user.email", "fixture@example.invalid");
  const put = async (path: string, text: string | Buffer) => { await mkdir(join(root, path, ".."), { recursive: true }); await writeFile(join(root, path), text); };
  if (initial) { await put("file.txt", "base\n"); await put("unchanged.txt", "stable\nsecond\n"); await git("add", "."); await git("commit", "-m", "base"); await git("branch", "target"); }
  const scratch = join(directory, "worker");
  const harness = experimental_createHostEntryHarness(entry, { experimental_paths: { dataDir: join(directory, "data"), tempDir: scratch } });
  cleanups.push(() => harness.experimental_dispose());
  const inspect = async () => value(await harness.experimental_call("inspectComparison", { schemaVersion: 1, rootPath: root, selectedRef: "refs/heads/target" }));
  const capture = async (limits: CollectionLimits = DEFAULT_COLLECTION_LIMITS): Promise<Capture> => value(await harness.experimental_call("captureComparison", { schemaVersion: 1, rootPath: root, selectedRef: "refs/heads/target", expectedMetadata: await inspect(), limits }));
  const items = async (captured: Capture) => value(await harness.experimental_call("readCapture", { schemaVersion: 1, captureId: captured.captureId, itemIds: captured.manifest.files.flatMap((file) => file.textItemIds) })).items;
  return { directory, root, scratch, git, put, harness, inspect, capture, items };
}
async function tree(directory: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  const visit = async (path: string) => {
    for (const name of (await readdir(path)).sort()) {
      const absolute = join(path, name); const stat = await lstat(absolute);
      if (stat.isDirectory()) { result[relative(directory, absolute)] = `${stat.mode}:directory:${stat.mtimeMs}`; await visit(absolute); }
      else if (stat.isFile()) result[relative(directory, absolute)] = `${stat.mode}:${stat.mtimeMs}:${createHash("sha256").update(await readFile(absolute)).digest("hex")}`;
      else if (stat.isSymbolicLink()) result[relative(directory, absolute)] = `${stat.mode}:${stat.mtimeMs}:link:${await readlink(absolute)}`;
    }
  };
  await visit(directory); return result;
}

describe("owning-host final-result collector", () => {
  it.each(["sha1", "sha256"] as const)("captures final committed, indexed, working and untracked content in %s repositories", async (format) => {
    const f = await fixture(format); await f.put("file.txt", "committed\n"); await f.git("commit", "-am", "change");
    await f.put("file.txt", "indexed\n"); await f.git("add", "file.txt"); await f.put("file.txt", "final\n");
    await f.put("new.txt", "untracked\n"); await f.put(".gitignore", "ignored.txt\n"); await f.put("ignored.txt", "secret\n");
    const metadata = await f.inspect(); expect(metadata.mergeBaseCommit.length).toBe(format === "sha1" ? 40 : 64);
    const capture = await f.capture(); const items = await f.items(capture);
    expect(items.filter((item) => item.path === "file.txt").map((item) => [item.side, item.text])).toEqual([["base", "base\n"], ["final", "final\n"]]);
    expect(capture.manifest.files.map((file) => file.path)).toEqual([".gitignore", "file.txt", "new.txt"]);
    expect(items.some((item) => /committed|indexed|secret/.test(item.text))).toBe(false);
  });

  it("omits staged edits canceled by the working copy and canceled indexed additions", async () => {
    const f = await fixture(); await f.put("file.txt", "staged\n"); await f.git("add", "file.txt"); await f.put("file.txt", "base\n");
    await f.put("canceled.txt", "addition\n"); await f.git("add", "canceled.txt"); await rm(join(f.root, "canceled.txt"));
    const captured = await f.capture(); expect(captured.manifest).toMatchObject({ completeness: "complete", remainingCount: 0, files: [] });
    expect(await f.items(captured)).toEqual([]);
  });

  it("keeps metadata preflight source-free and creates no scratch or retained lease", async () => {
    const f = await fixture(); await f.put("source.bin", Buffer.alloc(1024, 0));
    let sourceReads = 0;
    hooks.beforeOpen = async (path) => { if (path.startsWith(`${f.root}/`)) { sourceReads++; throw new Error("Preflight read source"); } };
    const before = await tree(f.root);
    const repository = value(await f.harness.experimental_call("inspectRepository", { schemaVersion: 1, rootPath: f.root }));
    expect(repository).toMatchObject({ repositoryRoot: f.root, objectFormat: "sha1", branchesTruncated: false });
    expect(repository.branches.map((branch) => branch.ref)).toEqual(["refs/heads/main", "refs/heads/target"]);
    const metadata = await f.inspect(); expect(Object.keys(metadata).sort()).toEqual(["headCommit", "mergeBaseCommit", "repositoryRoot", "schemaVersion", "selectedRef", "targetCommit"]);
    await expect(readdir(f.scratch)).rejects.toMatchObject({ code: "ENOENT" });
    expect(f.harness.experimental_getRetainedWorkerLeaseCount()).toBe(0); expect(await tree(f.root)).toEqual(before);
    expect(sourceReads).toBe(0);
  });

  it("rejects moved consent metadata before creating source scratch", async () => {
    const f = await fixture(); const expectedMetadata = await f.inspect(); await f.put("file.txt", "new commit\n"); await f.git("commit", "-am", "new");
    const result = await f.harness.experimental_call("captureComparison", { schemaVersion: 1, rootPath: f.root, selectedRef: "refs/heads/target", expectedMetadata, limits: DEFAULT_COLLECTION_LIMITS });
    expect(result).toMatchObject({ status: "error", error: { code: "comparison_changed" } });
    await expect(readdir(f.scratch)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("represents exact renames, deleted files, modes, types, binary and literal Unicode paths", async () => {
    const f = await fixture(); await f.put("delete.txt", "gone\n"); await f.put("mode.sh", "echo test\n"); await f.put("type.txt", "regular\n"); await f.git("add", "."); await f.git("commit", "-m", "more"); await f.git("branch", "-f", "target");
    await rename(join(f.root, "file.txt"), join(f.root, "renamed.txt")); await rm(join(f.root, "delete.txt")); await chmod(join(f.root, "mode.sh"), 0o755);
    await rm(join(f.root, "type.txt")); await symlink("/outside/never-read", join(f.root, "type.txt"));
    await f.put("二 [literal].txt", "Привет 🌍\n"); await f.put("binary.bin", Buffer.from([1, 0, 2]));
    const capture = await f.capture(); const files = capture.manifest.files;
    expect(files.find((file) => file.path === "renamed.txt")).toMatchObject({ changeKind: "renamed", previousPath: "file.txt" });
    expect(files.find((file) => file.path === "delete.txt")).toMatchObject({ changeKind: "deleted", revision: { newPath: null, final: { mode: null, content: { state: "absent" } } } });
    expect(files.find((file) => file.path === "mode.sh")).toMatchObject({ changeKind: "mode_changed", revision: { base: { mode: "100644" }, final: { mode: "100755" } } });
    expect(files.find((file) => file.path === "type.txt")).toMatchObject({ changeKind: "type_changed", revision: { final: { mode: "120000" } } });
    expect(files.find((file) => file.path === "binary.bin")).toMatchObject({ binary: true, omissionReasons: ["binary"] });
    const items = await f.items(capture); expect(items.find((item) => item.path === "type.txt" && item.side === "final")?.text).toBe("/outside/never-read");
    expect(items.find((item) => item.path === "二 [literal].txt")?.text).toBe("Привет 🌍\n");
  });

  it("never runs hooks, filters, textconv or external diff and never mutates repository state", async () => {
    const f = await fixture(); const marker = join(f.directory, "executed"); const command = `touch '${marker}'`;
    await f.put(".gitattributes", "*.txt filter=unsafe diff=unsafe\n");
    await f.git("config", "filter.unsafe.clean", command); await f.git("config", "filter.unsafe.process", command); await f.git("config", "filter.unsafe.required", "true");
    await f.git("config", "diff.unsafe.textconv", command); await f.git("config", "diff.external", command); await f.git("config", "core.fsmonitor", command);
    await writeFile(join(f.root, ".git", "hooks", "post-index-change"), `#!/bin/sh\n${command}\n`, { mode: 0o755 }); await f.put("file.txt", "changed\n");
    const before = await tree(f.root); const capture = await f.capture(); await f.items(capture);
    expect(value(await f.harness.experimental_call("validateCapture", { schemaVersion: 1, captureId: capture.captureId }))).toMatchObject({ state: "matching" });
    await f.harness.experimental_call("releaseCapture", { schemaVersion: 1, captureId: capture.captureId });
    expect(await tree(f.root)).toEqual(before); await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([
    ["manifest entries", { manifestEntries: 1 }, "manifest_entry_limit"],
    ["manifest bytes", {}, "manifest_byte_limit"],
    ["initial files", { initialFiles: 1 }, "initial_file_limit"],
    ["aggregate UTF8", { initialTextBytes: 4 }, "initial_text_limit"],
    ["whole item UTF8", { textItemBytes: 3 }, "item_byte_limit"],
  ] as const)("enforces %s bounds and retains truthful omissions", async (_name, limits, reason) => {
    const f = await fixture(); await f.put("a.txt", "éé\n"); await f.put("b.txt", "another\n");
    const effectiveLimits: CollectionLimits = { ...DEFAULT_COLLECTION_LIMITS, ...limits };
    if (reason === "manifest_byte_limit") {
      const complete = await f.capture();
      effectiveLimits.manifestBytes = serializedBytes(complete.manifest) - 1;
    }
    const capture = await f.capture(effectiveLimits);
    expect(capture.manifest.limitsReached).toContain(reason);
    if (reason.startsWith("manifest")) expect(capture.manifest).toMatchObject({ completeness: "incomplete", remainingCount: null });
    else expect(capture.manifest.completeness).toBe("complete");
    if (reason === "manifest_byte_limit") {
      expect(serializedBytes(capture.manifest)).toBeLessThanOrEqual(effectiveLimits.manifestBytes);
      expect(capture.manifest.files.map((file) => file.path)).toEqual(["a.txt"]);
    }
    const items = await f.items(capture);
    expect(items.every((item) => item.complete && Buffer.byteLength(item.text) === item.byteLength)).toBe(true);
    expect(items.reduce((sum, item) => sum + item.byteLength, 0)).toBeLessThanOrEqual(capture.limits.initialTextBytes);
    expect(items.every((item) => item.byteLength <= capture.limits.textItemBytes)).toBe(true);
  });

  it("does not replace invalid UTF8 and admits whole multibyte items exactly at the byte limit", async () => {
    const f = await fixture(); await f.put("a.txt", "éé"); await f.put("invalid.txt", Buffer.from([0xc3, 0x28]));
    const capture = await f.capture({ ...DEFAULT_COLLECTION_LIMITS, textItemBytes: 4 });
    expect((await f.items(capture)).find((item) => item.path === "a.txt")).toMatchObject({ text: "éé", byteLength: 4 });
    expect(capture.manifest.files.find((file) => file.path === "invalid.txt")).toMatchObject({ binary: false, omissionReasons: ["invalid_encoding"] });
  });

  it("returns typed missing ref, unborn HEAD, unavailable repository and unrelated-history failures", async () => {
    const f = await fixture();
    expect(await f.harness.experimental_call("inspectComparison", { schemaVersion: 1, rootPath: f.root, selectedRef: "refs/heads/missing" })).toMatchObject({ status: "error", error: { code: "missing_ref" } });
    expect(await f.harness.experimental_call("inspectRepository", { schemaVersion: 1, rootPath: f.directory })).toMatchObject({ status: "error", error: { code: "repository_unavailable" } });
    await f.git("checkout", "--orphan", "unrelated"); await f.git("rm", "-rf", "."); await f.put("orphan.txt", "orphan\n"); await f.git("add", "."); await f.git("commit", "-m", "unrelated");
    expect(await f.harness.experimental_call("inspectComparison", { schemaVersion: 1, rootPath: f.root, selectedRef: "refs/heads/target" })).toMatchObject({ status: "error", error: { code: "missing_merge_base" } });
    const unborn = await fixture("sha1", false); const target = await f.git("rev-parse", "refs/heads/target");
    // Transfer only fixture history, before invoking the collector.
    await unborn.git("fetch", f.root, `${target}:refs/heads/target`);
    expect(await unborn.harness.experimental_call("inspectComparison", { schemaVersion: 1, rootPath: unborn.root, selectedRef: "refs/heads/target" })).toMatchObject({ status: "error", error: { code: "unborn_head" } });
  });

  it("rejects unresolved conflicts instead of returning an empty comparison", async () => {
    const f = await fixture(); await f.git("checkout", "-b", "other"); await f.put("file.txt", "other\n"); await f.git("commit", "-am", "other");
    await f.git("checkout", "main"); await f.put("file.txt", "main\n"); await f.git("commit", "-am", "main"); await expect(f.git("merge", "other")).rejects.toThrow();
    expect(await f.harness.experimental_call("captureComparison", { schemaVersion: 1, rootPath: f.root, selectedRef: "refs/heads/target", expectedMetadata: await f.inspect(), limits: DEFAULT_COLLECTION_LIMITS })).toMatchObject({ status: "error", error: { code: "unresolved_conflicts" } });
    expect(f.harness.experimental_getRetainedWorkerLeaseCount()).toBe(0);
  });

  it("detects changed captured content, modes and membership before publication", async () => {
    const f = await fixture(); await f.put("file.txt", "captured\n"); const capture = await f.capture();
    await f.put("new.txt", "new\n");
    expect(value(await f.harness.experimental_call("validateCapture", { schemaVersion: 1, captureId: capture.captureId }))).toMatchObject({ state: "changed" });
    await rm(join(f.root, "new.txt")); await chmod(join(f.root, "file.txt"), 0o755);
    expect(value(await f.harness.experimental_call("validateCapture", { schemaVersion: 1, captureId: capture.captureId }))).toMatchObject({ state: "changed" });
    await chmod(join(f.root, "file.txt"), 0o644); await f.put("file.txt", "later\n");
    expect(value(await f.harness.experimental_call("validateCapture", { schemaVersion: 1, captureId: capture.captureId }))).toMatchObject({ state: "changed" });
  });

  it("registers and revalidates unchanged evidence, verifies ranges and rejects forged evidence", async () => {
    const f = await fixture(); await f.put("file.txt", "changed\n"); const capture = await f.capture();
    const reference: EvidenceRequest = { schemaVersion: 1, evidenceId: "consumer", path: "unchanged.txt", side: "final", digest: createHash("sha256").update("stable\nsecond\n").digest("hex"), range: { start: 1, end: 2 }, role: "dependency", relationship: { kind: "unchanged", captureId: capture.captureId } };
    const validate = async (references: EvidenceRequest[]) => value(await f.harness.experimental_call("validateEvidence", { schemaVersion: 1, captureId: capture.captureId, references })).results;
    expect(await validate([{ ...reference, digest: "0".repeat(64) }])).toMatchObject([{ state: "rejected", error: { code: "digest_mismatch" } }]);
    expect(await validate([{ ...reference, range: { start: 1, end: 3 } }])).toMatchObject([{ state: "rejected", error: { code: "invalid_evidence" } }]);
    const result = (await validate([reference]))[0]!; expect(result.state).toBe("validated");
    expect(value(await f.harness.experimental_call("validateCapture", { schemaVersion: 1, captureId: capture.captureId }))).toMatchObject({ state: "matching" });
    await f.put("unchanged.txt", "modified consumer\n");
    expect(value(await f.harness.experimental_call("validateCapture", { schemaVersion: 1, captureId: capture.captureId }))).toMatchObject({ state: "changed" });
    if (result.state !== "validated") throw new Error("Expected evidence");
    await f.harness.experimental_call("releaseCapture", { schemaVersion: 1, captureId: capture.captureId });
    expect(value(await f.harness.experimental_call("readEvidence", { schemaVersion: 1, rootPath: f.root, comparison: capture.comparison, evidence: result.evidence }))).toMatchObject({ state: "unavailable", message: "Captured source is no longer available", currentNavigation: { label: "Current source" } });
  });

  it("serves immutable base evidence after release and never substitutes edited final text", async () => {
    const f = await fixture(); await f.put("file.txt", "changed\n"); const capture = await f.capture(); const file = capture.manifest.files[0]!;
    const references = (["base", "final"] as const).map((side): EvidenceRequest => ({ schemaVersion: 1, evidenceId: side, path: file.path, side, digest: createHash("sha256").update(side === "base" ? "base\n" : "changed\n").digest("hex"), range: { start: 1, end: 1 }, role: "observation", relationship: { kind: "changed", pathId: file.pathId } }));
    const evidence = value(await f.harness.experimental_call("validateEvidence", { schemaVersion: 1, captureId: capture.captureId, references })).results;
    await f.harness.experimental_call("releaseCapture", { schemaVersion: 1, captureId: capture.captureId }); await f.put("file.txt", "later\n");
    for (const result of evidence) {
      if (result.state !== "validated") throw new Error("Expected validated evidence");
      const preview = value(await f.harness.experimental_call("readEvidence", { schemaVersion: 1, rootPath: f.root, comparison: capture.comparison, evidence: result.evidence }));
      if (result.evidence.side === "base") expect(preview).toMatchObject({ state: "available", source: "verified_base", text: "base\n" });
      else expect(preview).toMatchObject({ state: "unavailable" });
    }
  });

  it("rejects evidence reads through symlinked parent directories", async () => {
    const f = await fixture(); await f.put("file.txt", "changed\n"); const capture = await f.capture();
    await mkdir(join(f.directory, "outside")); await writeFile(join(f.directory, "outside", "secret.txt"), "secret\n"); await symlink(join(f.directory, "outside"), join(f.root, "escape"));
    const results = value(await f.harness.experimental_call("validateEvidence", { schemaVersion: 1, captureId: capture.captureId, references: [{ schemaVersion: 1, evidenceId: "escape", path: "escape/secret.txt", side: "final", digest: createHash("sha256").update("secret\n").digest("hex"), range: { start: 1, end: 1 }, role: "dependency", relationship: { kind: "unchanged", captureId: capture.captureId } }] })).results;
    expect(results).toMatchObject([{ state: "rejected", error: { code: "invalid_evidence" } }]);
  });

  it("retains generation-owned content independently of later working-copy edits", async () => {
    const f = await fixture(); await f.put("file.txt", "changed\n"); const capture = await f.capture();
    expect(f.harness.experimental_getRetainedWorkerLeaseCount()).toBe(1);
    const [directory] = await readdir(f.scratch);
    expect(directory).toBeTruthy(); expect(relative(f.root, join(f.scratch, directory!))).toMatch(/^\.\.\//);
    await f.put("file.txt", "later\n");
    const items = await f.items(capture);
    expect(items.filter((item) => item.path === "file.txt").map((item) => item.text)).toEqual(["base\n", "changed\n"]);
  });

  it("cleans retained scratch, rejects released reads and makes release idempotent", async () => {
    const f = await fixture(); await f.put("file.txt", "changed\n"); const capture = await f.capture();
    expect(await f.harness.experimental_call("readCapture", { schemaVersion: 1, captureId: capture.captureId, itemIds: ["unknown"] })).toMatchObject({ status: "error", error: { code: "not_found" } });
    expect(value(await f.harness.experimental_call("releaseCapture", { schemaVersion: 1, captureId: capture.captureId }))).toEqual({ schemaVersion: 1, released: true });
    expect(value(await f.harness.experimental_call("releaseCapture", { schemaVersion: 1, captureId: capture.captureId }))).toEqual({ schemaVersion: 1, released: false });
    expect(f.harness.experimental_getRetainedWorkerLeaseCount()).toBe(0); expect(await readdir(f.scratch)).toEqual([]);
    expect(await f.harness.experimental_call("readCapture", { schemaVersion: 1, captureId: capture.captureId, itemIds: [] })).toMatchObject({ status: "error", error: { code: "capture_unavailable" } });
    await f.capture(); await f.harness.experimental_dispose(); expect(f.harness.experimental_getRetainedWorkerLeaseCount()).toBe(0); expect(await readdir(f.scratch)).toEqual([]);
  });

  it("honors call cancellation without leaking child processes or scratch leases", async () => {
    const f = await fixture(); const tracker = experimental_trackChildProcesses(); cleanups.push(async () => { tracker.dispose(); });
    const controller = new AbortController(); controller.abort();
    expect(await f.harness.experimental_call("captureComparison", { schemaVersion: 1, rootPath: f.root, selectedRef: "refs/heads/target", expectedMetadata: await f.inspect(), limits: DEFAULT_COLLECTION_LIMITS }, { signal: controller.signal })).toMatchObject({ status: "error", error: { code: "canceled" } });
    expect(f.harness.experimental_getRetainedWorkerLeaseCount()).toBe(0); expect(tracker.running()).toEqual([]);
  });

  it("publishes deterministic empty captures and stable fingerprints without inventing items", async () => {
    const f = await fixture(); const first = await f.capture(); const second = await f.capture();
    expect(first.manifest).toEqual({ schemaVersion: 1, files: [], completeness: "complete", remainingCount: 0, limitsReached: [] });
    expect(first.fingerprint).toBe(second.fingerprint); expect(await f.items(first)).toEqual([]);
    expect(value(await f.harness.experimental_call("validateCapture", { schemaVersion: 1, captureId: first.captureId }))).toMatchObject({ state: "matching", fingerprint: first.fingerprint });
  });

  it("ignores index history, honors tracked ignores and excludes ignored directories", async () => {
    const f = await fixture();
    await f.put(".gitignore", "file.txt\nprivate/\n"); await f.git("add", ".gitignore"); await f.git("commit", "-m", "ignore"); await f.git("branch", "-f", "target");
    await f.put("file.txt", "tracked despite ignore\n"); await f.put("private/secret.txt", "not admitted\n");
    await f.git("rm", "--cached", "unchanged.txt");
    const capture = await f.capture();
    expect(capture.manifest.files.map((file) => file.path)).toEqual(["file.txt"]);
    expect((await f.items(capture)).map((item) => item.text)).toEqual(["base\n", "tracked despite ignore\n"]);
  });

  it("preserves literal newline, colon and wildcard paths and byte-exact UTF8 including BOM", async () => {
    const f = await fixture(); const paths = [":(glob)*.txt", "line\nbreak.txt", "é.txt", "a.txt"];
    for (const path of paths) await f.put(path, "\ufeffé🌍\n");
    const capture = await f.capture(); const items = await f.items(capture);
    expect(capture.manifest.files.map((file) => file.path)).toEqual([...paths].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))));
    for (const item of items) {
      expect(item.text).toBe("\ufeffé🌍\n"); expect(item.byteLength).toBe(Buffer.byteLength(item.text));
      expect(item.digest).toBe(createHash("sha256").update(item.text).digest("hex"));
    }
    expect(capture.manifest.files.every((file) => file.revisionFingerprint === createHash("sha256").update(JSON.stringify(capturedRevisionSchema.parse(file.revision))).digest("hex"))).toBe(true);
  });

  it("uses the immutable merge base rather than the selected tip and distinguishes local and remote refs", async () => {
    const f = await fixture(); const base = await f.git("rev-parse", "HEAD");
    await f.git("checkout", "target"); await f.put("target-only.txt", "target branch only\n"); await f.git("add", "."); await f.git("commit", "-m", "target");
    const target = await f.git("rev-parse", "HEAD"); await f.git("update-ref", "refs/remotes/origin/target", target); await f.git("checkout", "main");
    await f.put("file.txt", "reviewed\n"); await f.git("commit", "-am", "head");
    const repository = value(await f.harness.experimental_call("inspectRepository", { schemaVersion: 1, rootPath: f.root }));
    expect(repository.branches).toContainEqual({ ref: "refs/remotes/origin/target", label: "origin/target", kind: "remote" });
    const comparison = value(await f.harness.experimental_call("inspectComparison", { schemaVersion: 1, rootPath: f.root, selectedRef: "refs/remotes/origin/target" }));
    expect(comparison).toMatchObject({ mergeBaseCommit: base, targetCommit: target, selectedRef: "refs/remotes/origin/target" });
    const capture = value(await f.harness.experimental_call("captureComparison", { schemaVersion: 1, rootPath: f.root, selectedRef: comparison.selectedRef, expectedMetadata: comparison, limits: DEFAULT_COLLECTION_LIMITS }));
    expect(capture.manifest.files.map((file) => file.path)).toEqual(["file.txt"]);
    expect((await f.items(capture)).find((item) => item.side === "base")?.text).toBe("base\n");
    await expect(f.harness.experimental_call("inspectComparison", { schemaVersion: 1, rootPath: f.root, selectedRef: "target" })).rejects.toThrow();
  });

  it("rejects criss-cross history with multiple merge bases", async () => {
    const f = await fixture(); const parent = await f.git("rev-parse", "HEAD"); const tree = await f.git("rev-parse", "HEAD^{tree}");
    const left = await f.git("commit-tree", tree, "-p", parent, "-m", "left");
    const right = await f.git("commit-tree", tree, "-p", parent, "-m", "right");
    const head = await f.git("commit-tree", tree, "-p", left, "-p", right, "-m", "head merge");
    const target = await f.git("commit-tree", tree, "-p", right, "-p", left, "-m", "target merge");
    await f.git("update-ref", "refs/heads/main", head); await f.git("update-ref", "refs/heads/target", target);
    expect(await f.harness.experimental_call("inspectComparison", { schemaVersion: 1, rootPath: f.root, selectedRef: "refs/heads/target" })).toMatchObject({ status: "error", error: { code: "ambiguous_merge_base" } });
    expect(f.harness.experimental_getRetainedWorkerLeaseCount()).toBe(0);
    await expect(readdir(f.scratch)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("canonicalizes nested and symlink roots, including repository names with surrounding spaces", async () => {
    const f = await fixture(); const root = join(f.directory, " repo "); await rename(f.root, root); await mkdir(join(root, "nested"));
    const alias = join(f.directory, "alias"); await symlink(root, alias);
    for (const rootPath of [join(root, "nested"), alias]) {
      expect(value(await f.harness.experimental_call("inspectComparison", { schemaVersion: 1, rootPath, selectedRef: "refs/heads/target" })).repositoryRoot).toBe(root);
    }
  });

  it("keeps oversized unchanged files absent from the comparison, including canceled staging", async () => {
    const f = await fixture(); const content = "x".repeat(8192);
    await f.put("large.txt", content); await f.git("add", "."); await f.git("commit", "-m", "large"); await f.git("branch", "-f", "target");
    await f.put("large.txt", `${content}staged`); await f.git("add", "large.txt"); await f.put("large.txt", content);
    const capture = await f.capture({ ...DEFAULT_COLLECTION_LIMITS, textItemBytes: 16 });
    expect(capture.manifest).toMatchObject({ files: [], completeness: "complete", limitsReached: [] });
  });

  it("keeps exact oversized renames and simultaneous executable changes without admitting clipped source", async () => {
    const f = await fixture(); await f.put("large.txt", "x".repeat(8192));
    await f.git("add", "."); await f.git("commit", "-m", "large"); await f.git("branch", "-f", "target");
    await rename(join(f.root, "large.txt"), join(f.root, "renamed.txt")); await chmod(join(f.root, "renamed.txt"), 0o755);
    const capture = await f.capture({ ...DEFAULT_COLLECTION_LIMITS, textItemBytes: 16 });
    expect(capture.manifest.files).toMatchObject([{ path: "renamed.txt", previousPath: "large.txt", changeKind: "renamed", revision: { base: { mode: "100644" }, final: { mode: "100755" } }, textItemIds: [] }]);
    expect(await f.items(capture)).toEqual([]);
  });

  it("preserves indexed rename identity while supplying only the final edited destination", async () => {
    const f = await fixture(); const base = Array.from({ length: 20 }, (_, i) => `line ${i}\n`).join("");
    await f.put("file.txt", base); await f.git("commit", "-am", "longer"); await f.git("branch", "-f", "target");
    await f.git("mv", "file.txt", "renamed.txt"); await f.put("renamed.txt", `${base}indexed\n`); await f.git("add", ".");
    await f.put("renamed.txt", `${base}final\n`);
    const capture = await f.capture();
    expect(capture.manifest.files).toMatchObject([{ path: "renamed.txt", previousPath: "file.txt", changeKind: "renamed" }]);
    expect((await f.items(capture)).map((item) => [item.side, item.path, item.text]).sort()).toEqual([["base", "file.txt", base], ["final", "renamed.txt", `${base}final\n`]]);
  });

  it("treats a directory replaced by an external symlink as child deletions without following the symlink", async () => {
    const f = await fixture(); await f.put("directory/file.txt", "inside\n"); await f.git("add", "."); await f.git("commit", "-m", "directory"); await f.git("branch", "-f", "target");
    await mkdir(join(f.directory, "outside")); await writeFile(join(f.directory, "outside", "file.txt"), "outside-secret\n");
    await rm(join(f.root, "directory"), { recursive: true }); await symlink(join(f.directory, "outside"), join(f.root, "directory"));
    const capture = await f.capture();
    expect(capture.manifest.files.find((file) => file.path === "directory/file.txt")).toMatchObject({ changeKind: "deleted" });
    expect((await f.items(capture)).some((item) => item.text === "outside-secret\n")).toBe(false);
  });

  it("represents initialized and uninitialized submodule commit changes without reading nested contents", async () => {
    const f = await fixture(); const sub = await fixture();
    await f.git("-c", "protocol.file.allow=always", "submodule", "add", sub.root, "dependency"); await f.git("commit", "-am", "submodule"); await f.git("branch", "-f", "target");
    await writeFile(join(f.root, "dependency", "file.txt"), "nested source must not enter payload\n");
    await f.git("-C", join(f.root, "dependency"), "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-am", "nested");
    const oid = await f.git("-C", join(f.root, "dependency"), "rev-parse", "HEAD");
    let capture = await f.capture();
    expect(capture.manifest.files).toMatchObject([{ path: "dependency", changeKind: "modified", omissionReasons: ["submodule"], revision: { base: { mode: "160000" }, final: { mode: "160000" } } }]);
    expect(await f.items(capture)).toEqual([]);
    await f.git("update-index", "--cacheinfo", `160000,${oid},dependency`); await rm(join(f.root, "dependency"), { recursive: true }); await mkdir(join(f.root, "dependency"));
    capture = await f.capture();
    expect(capture.manifest.files[0]?.revision.final.content).toMatchObject({ state: "omitted", reason: "submodule", digest: createHash("sha256").update(oid).digest("hex") });
    expect(await f.items(capture)).toEqual([]);
  });

  it("admits exactly bounded items, both sides of one file, and exact manifest bytes", async () => {
    const f = await fixture(); await f.put("file.txt", "éé\n");
    const limits = { ...DEFAULT_COLLECTION_LIMITS, initialFiles: 1, initialTextBytes: 10, textItemBytes: 5, manifestEntries: 1 };
    const first = await f.capture(limits);
    expect(first.manifest).toMatchObject({ completeness: "complete", limitsReached: [], files: [{ path: "file.txt" }] });
    expect((await f.items(first)).map((item) => item.byteLength)).toEqual([5, 5]);
    const exact = await f.capture({ ...limits, manifestBytes: serializedBytes(first.manifest) });
    expect(exact.manifest).toEqual(first.manifest);
    const below = await f.capture({ ...limits, manifestBytes: serializedBytes(first.manifest) - 1 });
    expect(below.manifest).toMatchObject({ completeness: "incomplete", remainingCount: null, limitsReached: ["manifest_byte_limit"] });
    expect(serializedBytes(below.manifest)).toBeLessThanOrEqual(below.limits.manifestBytes);
    expect(await f.harness.experimental_call("captureComparison", { schemaVersion: 1, rootPath: f.root, selectedRef: "refs/heads/target", expectedMetadata: await f.inspect(), limits: { ...limits, manifestBytes: 1 } })).toMatchObject({ status: "error", error: { code: "limit_exceeded" } });
  });

  it("stops text admission at the first aggregate bound and retains later known paths", async () => {
    const f = await fixture(); await f.put("a.txt", "overshoots\n"); await f.put("b.txt", "x");
    const capture = await f.capture({ ...DEFAULT_COLLECTION_LIMITS, initialTextBytes: 1 });
    expect(capture.manifest.files.map((file) => [file.path, file.omissionReasons])).toEqual([["a.txt", ["initial_text_limit"]], ["b.txt", ["initial_text_limit"]]]);
    expect(await f.items(capture)).toEqual([]);
  });

  it("rejects cross-file working-copy changes between collection observations", async () => {
    const f = await fixture(); await f.put("a.txt", "first\n"); await f.put("b.txt", "second\n"); let changed = false;
    hooks.beforeOpen = async (path) => {
      if (!changed && path === join(f.root, "b.txt")) { changed = true; await f.put("a.txt", "concurrent\n"); }
    };
    expect(await f.harness.experimental_call("captureComparison", { schemaVersion: 1, rootPath: f.root, selectedRef: "refs/heads/target", expectedMetadata: await f.inspect(), limits: DEFAULT_COLLECTION_LIMITS })).toMatchObject({ status: "error", error: { code: "capture_inconsistent" } });
    expect(f.harness.experimental_getRetainedWorkerLeaseCount()).toBe(0);
    await expect(readdir(f.scratch)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["source collection", "scratch persistence"] as const)("rejects ref movement during %s and removes incomplete scratch", async (phase) => {
    const f = await fixture(); await f.put("file.txt", "changed\n");
    const commit = await f.git("commit-tree", await f.git("rev-parse", "HEAD^{tree}"), "-p", await f.git("rev-parse", "HEAD"), "-m", "new target");
    const expectedMetadata = await f.inspect(); let moved = false;
    const move = async (path: string) => {
      if (!moved && (phase === "source collection" ? path === join(f.root, "file.txt") : path.startsWith(f.scratch))) {
        moved = true; await f.git("update-ref", "refs/heads/target", commit);
      }
    };
    if (phase === "source collection") hooks.beforeOpen = move; else hooks.afterWrite = move;
    expect(await f.harness.experimental_call("captureComparison", { schemaVersion: 1, rootPath: f.root, selectedRef: "refs/heads/target", expectedMetadata, limits: DEFAULT_COLLECTION_LIMITS })).toMatchObject({ status: "error", error: { code: "comparison_changed" } });
    expect(f.harness.experimental_getRetainedWorkerLeaseCount()).toBe(0);
    if (phase === "scratch persistence") expect(await readdir(f.scratch)).toEqual([]);
    else await expect(readdir(f.scratch)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects mismatched consent roots before reading source", async () => {
    const f = await fixture(); const expectedMetadata = { ...await f.inspect(), repositoryRoot: f.directory };
    hooks.beforeOpen = async () => { throw new Error("Source read before metadata admission"); };
    expect(await f.harness.experimental_call("captureComparison", { schemaVersion: 1, rootPath: f.root, selectedRef: "refs/heads/target", expectedMetadata, limits: DEFAULT_COLLECTION_LIMITS })).toMatchObject({ status: "error", error: { code: "comparison_changed" } });
  });

  it("validates renamed base references against the old path and previews active captured source", async () => {
    const f = await fixture(); await rename(join(f.root, "file.txt"), join(f.root, "renamed.txt")); const capture = await f.capture(); const file = capture.manifest.files[0]!;
    const request: EvidenceRequest = { schemaVersion: 1, evidenceId: "renamed-base", path: "file.txt", side: "base", digest: createHash("sha256").update("base\n").digest("hex"), range: { start: 1, end: 1 }, role: "observation", relationship: { kind: "changed", pathId: file.pathId } };
    const results = value(await f.harness.experimental_call("validateEvidence", { schemaVersion: 1, captureId: capture.captureId, references: [request, { ...request, evidenceId: "wrong-path", path: "renamed.txt" }] })).results;
    expect(results[1]).toMatchObject({ state: "rejected", error: { code: "invalid_evidence" } });
    if (results[0]?.state !== "validated") throw new Error("Expected renamed evidence");
    await f.put("renamed.txt", "later\n");
    expect(value(await f.harness.experimental_call("readEvidence", { schemaVersion: 1, rootPath: f.root, comparison: capture.comparison, evidence: results[0].evidence }))).toMatchObject({ state: "available", source: "active_capture", text: "base\n" });
  });

  it("rejects absent, binary, forged relationships, reused identifiers and empty-file line claims", async () => {
    const f = await fixture(); await f.put("binary.bin", Buffer.from([0, 1])); await f.put("empty.txt", ""); await f.put("file.txt", "changed\n"); const capture = await f.capture();
    const changed = (path: string): EvidenceRequest => ({ schemaVersion: 1, evidenceId: path, path, side: "final", digest: createHash("sha256").update(path === "empty.txt" ? "" : path === "binary.bin" ? Buffer.from([0, 1]) : "changed\n").digest("hex"), range: { start: 1, end: 1 }, role: "observation", relationship: { kind: "changed", pathId: capture.manifest.files.find((file) => file.path === path)!.pathId } });
    const final = changed("file.txt");
    const requests: EvidenceRequest[] = [
      changed("binary.bin"), changed("empty.txt"),
      { ...final, evidenceId: "missing", path: "missing.txt", relationship: { kind: "unchanged", captureId: capture.captureId } },
      { ...final, evidenceId: "forged", relationship: { kind: "changed", pathId: "unknown" } },
      { ...final, evidenceId: "fake-unchanged", relationship: { kind: "unchanged", captureId: capture.captureId } },
      final, { ...final, role: "dependency" },
    ];
    const results = value(await f.harness.experimental_call("validateEvidence", { schemaVersion: 1, captureId: capture.captureId, references: requests })).results;
    for (const index of [0, 1, 2, 3, 4, 6]) expect(results[index]).toMatchObject({ state: "rejected", error: { code: "invalid_evidence" } });
    expect(results[5]).toMatchObject({ state: "validated" });
  });

  it("does not mistake paths beyond the manifest bound for unchanged evidence", async () => {
    const f = await fixture(); await f.put("a.txt", "a\n"); await f.put("z.txt", "z\n"); const capture = await f.capture({ ...DEFAULT_COLLECTION_LIMITS, manifestEntries: 1 });
    const results = value(await f.harness.experimental_call("validateEvidence", { schemaVersion: 1, captureId: capture.captureId, references: [{ schemaVersion: 1, evidenceId: "omitted-changed", path: "z.txt", side: "final", digest: createHash("sha256").update("z\n").digest("hex"), range: { start: 1, end: 1 }, role: "dependency", relationship: { kind: "unchanged", captureId: capture.captureId } }] })).results;
    expect(results).toMatchObject([{ state: "rejected", error: { code: "invalid_evidence" } }]);
  });

  it("bounds additional evidence reads even when initial collection uses smaller item limits", async () => {
    const f = await fixture(); await f.put("large.txt", "x".repeat(LIMITS.textItemBytes + 1)); const capture = await f.capture({ ...DEFAULT_COLLECTION_LIMITS, textItemBytes: 1 });
    const file = capture.manifest.files[0]!;
    const results = value(await f.harness.experimental_call("validateEvidence", { schemaVersion: 1, captureId: capture.captureId, references: [{ schemaVersion: 1, evidenceId: "large", path: "large.txt", side: "final", digest: createHash("sha256").update("x".repeat(LIMITS.textItemBytes + 1)).digest("hex"), range: { start: 1, end: 1 }, role: "observation", relationship: { kind: "changed", pathId: file.pathId } }] })).results;
    expect(results).toMatchObject([{ state: "unavailable" }]);
  });

  it.each(["mode", "deletion"] as const)("does not substitute final evidence after a post-release %s change", async (change) => {
    const f = await fixture(); await f.put("file.txt", "changed\n"); const capture = await f.capture(); const file = capture.manifest.files[0]!;
    const results = value(await f.harness.experimental_call("validateEvidence", { schemaVersion: 1, captureId: capture.captureId, references: [{ schemaVersion: 1, evidenceId: "final", path: "file.txt", side: "final", digest: createHash("sha256").update("changed\n").digest("hex"), range: { start: 1, end: 1 }, role: "observation", relationship: { kind: "changed", pathId: file.pathId } }] })).results;
    if (results[0]?.state !== "validated") throw new Error("Expected evidence");
    const evidence = results[0].evidence; await f.harness.experimental_call("releaseCapture", { schemaVersion: 1, captureId: capture.captureId });
    expect(value(await f.harness.experimental_call("readEvidence", { schemaVersion: 1, rootPath: f.root, comparison: capture.comparison, evidence }))).toMatchObject({ state: "available", source: "verified_final", text: "changed\n" });
    if (change === "mode") await chmod(join(f.root, "file.txt"), 0o755); else await rm(join(f.root, "file.txt"));
    expect(value(await f.harness.experimental_call("readEvidence", { schemaVersion: 1, rootPath: f.root, comparison: capture.comparison, evidence }))).toMatchObject({ state: "unavailable", message: "Captured source is no longer available" });
  });

  it("rejects persisted evidence for another root and forged persisted mode or digest", async () => {
    const f = await fixture(); await f.put("file.txt", "changed\n"); const capture = await f.capture(); const file = capture.manifest.files[0]!;
    const results = value(await f.harness.experimental_call("validateEvidence", { schemaVersion: 1, captureId: capture.captureId, references: [{ schemaVersion: 1, evidenceId: "final", path: "file.txt", side: "final", digest: createHash("sha256").update("changed\n").digest("hex"), range: { start: 1, end: 1 }, role: "observation", relationship: { kind: "changed", pathId: file.pathId } }] })).results;
    if (results[0]?.state !== "validated") throw new Error("Expected evidence");
    const evidence = results[0].evidence; await f.harness.experimental_call("releaseCapture", { schemaVersion: 1, captureId: capture.captureId });
    expect(await f.harness.experimental_call("readEvidence", { schemaVersion: 1, rootPath: f.root, comparison: { ...capture.comparison, repositoryRoot: f.directory }, evidence })).toMatchObject({ status: "error", error: { code: "invalid_evidence" } });
    for (const forged of [{ ...evidence, mode: "100755" as const }, { ...evidence, digest: "0".repeat(64) }]) {
      expect(value(await f.harness.experimental_call("readEvidence", { schemaVersion: 1, rootPath: f.root, comparison: capture.comparison, evidence: forged }))).toMatchObject({ state: "unavailable" });
    }
  });

  it("cancels during scratch persistence and cleans every partial file and lease", async () => {
    const f = await fixture(); await f.put("file.txt", "changed\n"); const controller = new AbortController();
    hooks.afterWrite = async (path) => { if (path.startsWith(f.scratch)) controller.abort(); };
    expect(await f.harness.experimental_call("captureComparison", { schemaVersion: 1, rootPath: f.root, selectedRef: "refs/heads/target", expectedMetadata: await f.inspect(), limits: DEFAULT_COLLECTION_LIMITS }, { signal: controller.signal })).toMatchObject({ status: "error", error: { code: "canceled" } });
    expect(f.harness.experimental_getRetainedWorkerLeaseCount()).toBe(0); expect(await readdir(f.scratch)).toEqual([]);
  });

  it("honors metadata cancellation without emitting an invalid preparation outcome", async () => {
    const f = await fixture(); const controller = new AbortController(); controller.abort();
    await expect(f.harness.experimental_call("inspectComparison", { schemaVersion: 1, rootPath: f.root, selectedRef: "refs/heads/target" }, { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(f.harness.experimental_getRetainedWorkerLeaseCount()).toBe(0);
  });

  it("disposes in-flight collection before releasing worker-owned resources", async () => {
    const f = await fixture(); await f.put("file.txt", "changed\n");
    const entered = Promise.withResolvers<void>(); const resume = Promise.withResolvers<void>();
    hooks.beforeOpen = async (path) => { if (path === join(f.root, "file.txt")) { entered.resolve(); await resume.promise; } };
    const pending = f.capture(); await entered.promise;
    const disposing = f.harness.experimental_dispose(); resume.resolve();
    await expect(pending).rejects.toThrow(); await disposing;
    expect(f.harness.experimental_lifecycleSignal.aborted).toBe(true);
    expect(f.harness.experimental_getRetainedWorkerLeaseCount()).toBe(0);
    await expect(readdir(f.scratch)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses even configured scratch paths inside the reviewed worktree", async () => {
    const f = await fixture(); await f.put("file.txt", "changed\n");
    const harness = experimental_createHostEntryHarness(entry, { experimental_paths: { dataDir: join(f.directory, "other-data"), tempDir: join(f.root, "forbidden-scratch") } });
    cleanups.push(() => harness.experimental_dispose()); const before = await tree(f.root);
    expect(await harness.experimental_call("captureComparison", { schemaVersion: 1, rootPath: f.root, selectedRef: "refs/heads/target", expectedMetadata: await f.inspect(), limits: DEFAULT_COLLECTION_LIMITS })).toMatchObject({ status: "error", error: { code: "invalid_state" } });
    expect(await tree(f.root)).toEqual(before); expect(harness.experimental_getRetainedWorkerLeaseCount()).toBe(0);
  });

  it("rejects corrupted retained source instead of releasing unauthenticated text", async () => {
    const f = await fixture(); await f.put("file.txt", "changed\n"); const capture = await f.capture();
    const [directory] = await readdir(f.scratch); const id = capture.manifest.files[0]!.textItemIds[0]!;
    const path = join(f.scratch, directory!, `${id}.json`); const item = JSON.parse(await readFile(path, "utf8")) as { text: string };
    item.text = "fake\n"; await writeFile(path, JSON.stringify(item));
    expect(await f.harness.experimental_call("readCapture", { schemaVersion: 1, captureId: capture.captureId, itemIds: [id] })).toMatchObject({ status: "error", error: { code: "digest_mismatch" } });
  });

  it("keeps modified rename identity independent of staging and pairs duplicate contents deterministically", async () => {
    const f = await fixture(); const original = "one\ntwo\nthree\nfour\nfive\nsix\n";
    await f.put("file.txt", original); await f.git("commit", "-am", "base text"); await f.git("branch", "-f", "target");
    await rename(join(f.root, "file.txt"), join(f.root, "renamed.txt")); await f.put("renamed.txt", `${original}final\n`);
    const untracked = await f.capture(); expect(untracked.manifest.files).toMatchObject([{ changeKind: "renamed", previousPath: "file.txt", path: "renamed.txt" }]);
    await f.git("add", "-A"); const staged = await f.capture();
    expect(staged.manifest.files.map((file) => file.revision)).toEqual(untracked.manifest.files.map((file) => file.revision));
    await f.put("copy-a.txt", "same\n"); await f.put("copy-b.txt", "same\n"); await f.git("add", "."); await f.git("commit", "-m", "duplicate bases"); await f.git("branch", "-f", "target");
    await rename(join(f.root, "copy-a.txt"), join(f.root, "dest-b.txt")); await rename(join(f.root, "copy-b.txt"), join(f.root, "dest-a.txt"));
    const first = await f.capture(); const second = await f.capture();
    expect(first.fingerprint).toBe(second.fingerprint);
    expect(first.manifest.files.map((file) => [file.path, file.previousPath])).toEqual([["dest-a.txt", "copy-a.txt"], ["dest-b.txt", "copy-b.txt"]]);
  });

  it("keeps registered unchanged previews immutable while revalidating their final modes outside a bounded manifest", async () => {
    const f = await fixture(); await f.put("z-consumer.txt", "consumer\n"); await f.git("add", "."); await f.git("commit", "-m", "consumer"); await f.git("branch", "-f", "target");
    await f.put("a.txt", "a\n"); await f.put("b.txt", "b\n"); const capture = await f.capture({ ...DEFAULT_COLLECTION_LIMITS, manifestEntries: 1 });
    const results = value(await f.harness.experimental_call("validateEvidence", { schemaVersion: 1, captureId: capture.captureId, references: [{ schemaVersion: 1, evidenceId: "consumer-base", path: "z-consumer.txt", side: "base", digest: createHash("sha256").update("consumer\n").digest("hex"), range: { start: 1, end: 1 }, role: "dependency", relationship: { kind: "unchanged", captureId: capture.captureId } }] })).results;
    if (results[0]?.state !== "validated") throw new Error("Expected evidence");
    await chmod(join(f.root, "z-consumer.txt"), 0o755);
    expect(value(await f.harness.experimental_call("readEvidence", { schemaVersion: 1, rootPath: f.root, comparison: capture.comparison, evidence: results[0].evidence }))).toMatchObject({ state: "available", source: "active_capture", text: "consumer\n" });
    expect(value(await f.harness.experimental_call("validateCapture", { schemaVersion: 1, captureId: capture.captureId }))).toMatchObject({ state: "changed", mismatches: [{ kind: "evidence", path: "z-consumer.txt" }] });
  });

  it("serializes concurrent evidence registrations instead of rebinding an existing evidence identifier", async () => {
    const f = await fixture(); await f.put("file.txt", "changed\n"); const capture = await f.capture(); const file = capture.manifest.files[0]!;
    const reference: EvidenceRequest = { schemaVersion: 1, evidenceId: "same-id", path: "file.txt", side: "final", digest: createHash("sha256").update("changed\n").digest("hex"), range: { start: 1, end: 1 }, role: "observation", relationship: { kind: "changed", pathId: file.pathId } };
    const results = await Promise.all([reference, { ...reference, role: "dependency" as const }].map(async (request) => value(await f.harness.experimental_call("validateEvidence", { schemaVersion: 1, captureId: capture.captureId, references: [request] })).results[0]));
    expect(results).toMatchObject([{ state: "validated" }, { state: "rejected", error: { code: "invalid_evidence" } }]);
  });

  it("treats oversized unchanged investigation evidence as unavailable rather than reading or clipping its text", async () => {
    const f = await fixture(); const content = "x".repeat(LIMITS.textItemBytes + 1);
    await f.put("large-consumer.txt", content); await f.git("add", "."); await f.git("commit", "-m", "large consumer"); await f.git("branch", "-f", "target"); await f.put("file.txt", "changed\n");
    const capture = await f.capture();
    const results = value(await f.harness.experimental_call("validateEvidence", { schemaVersion: 1, captureId: capture.captureId, references: [{ schemaVersion: 1, evidenceId: "large-consumer", path: "large-consumer.txt", side: "final", digest: createHash("sha256").update(content).digest("hex"), range: { start: 1, end: 1 }, role: "dependency", relationship: { kind: "unchanged", captureId: capture.captureId } }] })).results;
    expect(results).toMatchObject([{ state: "unavailable" }]);
  });

  it("leaves a linked worktree, shared objects, refs and its external index unchanged", async () => {
    const f = await fixture(); const root = join(f.directory, "linked");
    await f.git("worktree", "add", "-b", "linked", root); await writeFile(join(root, "file.txt"), "linked working copy\n");
    const expectedMetadata = value(await f.harness.experimental_call("inspectComparison", { schemaVersion: 1, rootPath: root, selectedRef: "refs/heads/target" }));
    const beforeRepository = await tree(f.root); const beforeWorktree = await tree(root);
    const capture = value(await f.harness.experimental_call("captureComparison", { schemaVersion: 1, rootPath: root, selectedRef: "refs/heads/target", expectedMetadata, limits: DEFAULT_COLLECTION_LIMITS }));
    expect(capture.comparison.repositoryRoot).toBe(root); expect((await f.items(capture)).find((item) => item.side === "final")?.text).toBe("linked working copy\n");
    await f.harness.experimental_call("releaseCapture", { schemaVersion: 1, captureId: capture.captureId });
    expect(await tree(f.root)).toEqual(beforeRepository); expect(await tree(root)).toEqual(beforeWorktree);
  });
});
