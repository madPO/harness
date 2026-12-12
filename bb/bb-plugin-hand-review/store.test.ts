import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  DEFAULT_COLLECTION_LIMITS, DEFAULT_COLLECTION_POLICY, DEFAULT_DISCLOSURE,
  comparisonIdentitySchema, evidenceMetadataSchema, executionSchema, preflightRecordSchema,
  reportProposalSchema, reportSchema, textItemSchema,
  type Outcome, type OwnedRunRequest, type PluginDatabase, type PublicationRequest, type ReportProposal,
  type Run, type RunState, type StoreStorage, type ReviewStore, type ComparisonIdentity, type TextItem,
  type EvidenceMetadata, type ExecutionSettings, type PreflightRecord, type ReportValidationContext,
} from "./contract";
import { calculateCoverage, validateCandidate } from "./report";
import { createStore } from "./store";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now();
const RAW = "const STORAGE_PRIVATE_SOURCE_SENTINEL = 'never persist this';\n";
const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

interface ReviewData {
  comparison: ComparisonIdentity;
  items: TextItem[];
  evidence: EvidenceMetadata[];
  proposal: ReportProposal;
  execution: ExecutionSettings;
  preflight: PreflightRecord;
  context: ReportValidationContext;
}

// Exercise the SDK-shaped storage boundary with real, durable SQLite files.
function storageFor(db: PluginDatabase): StoreStorage {
  return {
    database: () => db,
    migrate(database, statements) {
      database.transaction(() => {
        database.exec("CREATE TABLE IF NOT EXISTS test_migrations (position INTEGER PRIMARY KEY, statement TEXT NOT NULL)");
        statements.forEach((statement, position) => {
          const prior = database.prepare("SELECT statement FROM test_migrations WHERE position = ?").get(position) as { statement: string } | undefined;
          if (prior) {
            if (prior.statement !== statement) throw new Error("An existing migration changed");
            return;
          }
          database.exec(statement);
          database.prepare("INSERT INTO test_migrations VALUES (?, ?)").run(position, statement);
        });
      }).immediate();
    },
  };
}
function databaseFixture() {
  const directory = mkdtempSync(join(tmpdir(), "hand-review-store-"));
  const filename = join(directory, "review.sqlite");
  const connect = () => {
    const db = new Database(filename);
    db.pragma("journal_mode = WAL");
    db.pragma("busy_timeout = 5000");
    return db;
  };
  let db = connect();
  let store = createStore(storageFor(db));
  cleanup.push(() => { store.dispose(); if (db.open) db.close(); rmSync(directory, { recursive: true, force: true }); });
  return {
    get db() { return db; },
    get store() { return store; },
    reopen() { store.dispose(); db.close(); db = connect(); store = createStore(storageFor(db)); },
    anotherStore() {
      const other = connect();
      const otherStore = createStore(storageFor(other));
      cleanup.push(() => { otherStore.dispose(); if (other.open) other.close(); });
      return otherStore;
    },
  };
}
function ok<T>(result: Outcome<T>): T {
  if (result.status !== "ok") throw new Error(JSON.stringify(result.error));
  return result.value;
}
const owned = (run: Run): OwnedRunRequest => ({ threadId: run.threadId, runId: run.runId, expectedGeneration: run.generation });
const failure = { schemaVersion: 1 as const, code: "analysis_failed" as const, message: "Analysis failed.", retryable: false };
function prepare(store: ReviewStore, runId = "run", threadId = "thread", at = NOW) {
  return store.createPrepared({ schemaVersion: 1, runId, threadId, projectId: "project", environmentId: "env", hostId: "host",
    repositories: [{ repositoryId: "repo", repositoryRoot: "/repo", label: "Repository", branchesTruncated: false,
      branches: [{ ref: "refs/heads/main", label: "main", kind: "local" }, { ref: "refs/heads/other", label: "other", kind: "local" }] }],
    selection: null, at }).run;
}
function transition(store: ReviewStore, run: Run, nextState: RunState, at = NOW + 8): Run {
  const result = store.transition({ schemaVersion: 1, ...owned(run), expectedStates: [run.state], nextState, at,
    failure: nextState === "failed" || nextState === "interrupted" ? failure : null });
  if (result.state !== "applied") throw new Error(JSON.stringify(result.error));
  return result.run;
}
function dataFor(run: Run, empty = false, at = NOW): ReviewData {
  const digest = createHash("sha256").update(RAW).digest("hex");
  const comparison = comparisonIdentitySchema.parse({ schemaVersion: 1, environmentId: "env", hostId: "host", repositoryId: "repo",
    capture: { schemaVersion: 1, captureId: `capture-${run.runId}`, capturedAt: at + 4, fingerprint: "d".repeat(64),
      comparison: { schemaVersion: 1, repositoryRoot: "/repo", selectedRef: "refs/heads/main", targetCommit: "a".repeat(40),
        headCommit: "b".repeat(40), mergeBaseCommit: "c".repeat(40) }, limits: DEFAULT_COLLECTION_LIMITS,
      manifest: { schemaVersion: 1, completeness: "complete", remainingCount: 0, limitsReached: [], files: empty ? [] : [{
        schemaVersion: 1, pathId: "p0", path: "src/change.ts", previousPath: null, changeKind: "added", binary: false,
        origin: "untracked", revisionFingerprint: "e".repeat(64), textItemIds: ["item"], omissionReasons: [],
        revision: { schemaVersion: 1, oldPath: null, newPath: "src/change.ts", base: { mode: null, content: { state: "absent" } },
          final: { mode: "100644", content: { state: "present", digest, byteLength: Buffer.byteLength(RAW) } } },
      }] } } });
  for (const file of comparison.capture.manifest.files) file.revisionFingerprint = createHash("sha256").update(JSON.stringify(file.revision)).digest("hex");
  const items = empty ? [] : [textItemSchema.parse({ schemaVersion: 1, itemId: "item", pathId: "p0", path: "src/change.ts", kind: "source",
    side: "final", digest, text: RAW, byteLength: Buffer.byteLength(RAW), lineCount: 1, complete: true })];
  const evidence = empty ? [] : [evidenceMetadataSchema.parse({ schemaVersion: 1, evidenceId: "e0", captureId: comparison.capture.captureId,
    path: "src/change.ts", side: "final", digest, range: { start: 1, end: 1 }, role: "observation", relationship: { kind: "changed", pathId: "p0" },
    mode: "100644", byteLength: Buffer.byteLength(RAW), lineCount: 1, validation: "validated", validatedAt: at + 8, unavailableReason: null })];
  const evidenceRequests = evidence.map(({ schemaVersion, evidenceId, path, side, digest: hash, range, role, relationship }) =>
    ({ schemaVersion, evidenceId, path, side, digest: hash, range, role, relationship }));
  const proposal = reportProposalSchema.parse({ schemaVersion: 1, groups: empty ? [] : [{ id: "group", title: "Expose a value",
    explanation: "Adds an exported value.", attention: "medium", attentionReason: "Consumers observe this value.", keyToReview: "Confirm consumer expectations.",
    files: [{ pathId: "p0" }], crossReferences: [], influence: [], questions: [{ id: "question", question: "Is the new value intended?",
      observations: ["A new value is exported."], uncertainty: "Intent needs confirmation.", references: evidenceRequests }] }],
    unclassified: { files: [], reason: null }, analyzedPathIds: empty ? [] : ["p0"], evidenceRequests,
    investigation: { completeness: "not_performed", additionalFilesRead: 0, additionalTextBytes: 0, elapsedMilliseconds: 0,
      limitsReached: [], unfinishedWork: [] } });
  const execution = executionSchema.parse({ schemaVersion: 1, providerId: "provider", model: "model", permissionMode: "auto",
    reasoningLevel: "high", serviceTier: "default", sessionOptions: {} });
  const preflight = preflightRecordSchema.parse({ schemaVersion: 1, preflightId: `preflight-${run.runId}`, createdAt: at + 1, invalidatedAt: null,
    binding: { schemaVersion: 1, threadId: run.threadId, runId: run.runId, environmentId: run.environmentId, hostId: run.hostId, repositoryId: "repo",
      comparison: comparison.capture.comparison, execution, collectionPolicy: DEFAULT_COLLECTION_POLICY, disclosure: DEFAULT_DISCLOSURE,
      generation: run.generation } });
  const context = { comparison, items, evidence };
  return { comparison, items, evidence, proposal, execution, preflight, context };
}
function collect(store: ReviewStore, run: Run, data: ReviewData, at = NOW): Run {
  run = ok(store.savePreflight(owned(run), data.preflight));
  run = ok(store.saveConsent(owned(run), { schemaVersion: 1, preflightId: data.preflight.preflightId, binding: data.preflight.binding,
    consentVersion: 1, consentedAt: at + 2 }));
  run = transition(store, run, "collecting", at + 3);
  return ok(store.bindCapture(owned(run), data.comparison, "f".repeat(64), at + 4));
}
function publication(run: Run, data: ReviewData, at = NOW): PublicationRequest {
  const capture = data.comparison.capture;
  const report = reportSchema.parse({ schemaVersion: 1, reportId: `report-${run.runId}`, threadId: run.threadId, runId: run.runId,
    generation: run.generation, comparison: { schemaVersion: 1, environmentId: "env", hostId: "host", repositoryId: "repo",
      capture: { schemaVersion: 1, captureId: capture.captureId, capturedAt: capture.capturedAt, comparison: capture.comparison, fingerprint: capture.fingerprint,
        manifestCompleteness: capture.manifest.completeness, capturedFileCount: capture.manifest.files.length, remainingCount: capture.manifest.remainingCount } },
    execution: data.execution, publishedAt: at + 9, groups: data.proposal.groups, unclassified: data.proposal.unclassified,
    coverage: calculateCoverage(data.proposal, data.context), evidence: data.evidence, empty: capture.manifest.files.length === 0 });
  return { schemaVersion: 1, ...owned(run), expectedWorkerId: run.workerId, expectedCaptureId: capture.captureId, report };
}
function ready(store: ReviewStore, runId = "run", threadId = "thread", at = NOW, empty = false, configure?: (data: ReviewData) => void) {
  let run = prepare(store, runId, threadId, at);
  const data = dataFor(run, empty, at);
  configure?.(data);
  data.context = { comparison: data.comparison, items: data.items, evidence: data.evidence };
  run = collect(store, run, data, at);
  if (!empty) {
    run = transition(store, run, "dispatching", at + 5);
    run = ok(store.bindWorker(owned(run), `worker-${runId}`, at + 6));
    run = transition(store, run, "running", at + 7);
    ok(store.saveCandidate(owned(run), run.workerId!, run.captureId!, data.proposal));
  }
  run = transition(store, run, "validating", at + 8);
  return { run, data, input: publication(run, data, at) };
}

describe("durable review storage", () => {
  it("uses the public SDK database and migration actions", async () => {
    const host = createFakePluginHost({ pluginId: "hand-review-storage" });
    try {
      const store = createStore(host.bb.storage);
      const run = prepare(store);
      expect(createStore(host.bb.storage).getCurrentRun(run.threadId)).toEqual(run);
      store.dispose();
    } finally { await host.harness.lifecycle.dispose(); }
  });

  it("restores panel settings and logical ownership after reopening durable storage", () => {
    const f = databaseFixture();
    const settings = { schemaVersion: 1 as const, panelId: "panel-restored", projectId: "project", hostId: "host",
      workspace: "worktree" as const, headRef: "refs/remotes/origin/feature", comparisonRef: "refs/heads/main",
      execution: executionSchema.parse({ schemaVersion: 1, providerId: "chosen-provider", model: "chosen-model",
        permissionMode: "auto", reasoningLevel: "high", serviceTier: "default", sessionOptions: { fast: false } }) };
    const run = f.store.createPrepared({ schemaVersion: 1, runId: "panel-run", threadId: settings.panelId,
      projectId: settings.projectId, environmentId: "panel-environment", hostId: settings.hostId,
      repositories: [], selection: null, panel: { settings }, at: NOW }).run;
    f.reopen();
    expect(f.store.getCurrentRun(settings.panelId)).toEqual(run);
    expect(f.store.getRun(settings.panelId, run.runId)?.panel?.settings).toEqual(settings);
    expect(f.store.getRun("other-panel", run.runId)).toBeNull();
    const legacy = prepare(f.store, "legacy-run");
    expect(legacy.panel).toBeUndefined();
    expect(f.store.getCurrentRun(settings.panelId)?.runId).toBe(run.runId);
  });
  it("allocates one current nonterminal generation across database handles", () => {
    const f = databaseFixture();
    const first = prepare(f.store);
    const other = f.anotherStore();
    const duplicate = other.createPrepared({ schemaVersion: 1, runId: "duplicate", threadId: "thread", projectId: "project",
      environmentId: "different-env", hostId: "different-host", repositories: [], selection: null, at: NOW + 1 });
    expect(duplicate).toEqual({ run: first, existing: true });
    expect(other.getRun("thread", "duplicate")).toBeNull();
    const canceled = transition(f.store, first, "canceled");
    const second = prepare(other, "second");
    expect(second.generation).toBe(canceled.generation + 1);
    expect(f.store.getCurrentRun("thread")?.runId).toBe("second");
    expect(f.store.getRun("thread", first.runId)?.state).toBe("canceled");
  });

  it("rolls preparation back when updating current ownership fails", () => {
    const f = databaseFixture();
    const first = transition(f.store, prepare(f.store), "canceled");
    f.db.exec("CREATE TRIGGER reject_current BEFORE UPDATE ON hand_review_threads BEGIN SELECT RAISE(ABORT, 'ownership failure'); END");
    expect(() => prepare(f.store, "replacement")).toThrow();
    expect(f.store.getCurrentRun("thread")).toEqual(first);
    expect(f.store.getRun("thread", "replacement")).toBeNull();
    f.db.exec("DROP TRIGGER reject_current");
    expect(prepare(f.store, "replacement").generation).toBe(2);
  });

  it("invalidates consent on replacement and prevents preflight identifier replay", () => {
    const f = databaseFixture();
    const run = prepare(f.store);
    const { preflight } = dataFor(run);
    ok(f.store.savePreflight(owned(run), preflight));
    const consent = { schemaVersion: 1 as const, preflightId: preflight.preflightId, binding: preflight.binding, consentVersion: 1 as const, consentedAt: NOW + 2 };
    ok(f.store.saveConsent(owned(run), consent));
    expect(ok(f.store.savePreflight(owned(run), preflight)).consent).toEqual(consent);
    const replacement = structuredClone(preflight);
    replacement.preflightId = "replacement";
    replacement.createdAt++;
    replacement.binding.comparison.selectedRef = "refs/heads/other";
    expect(ok(f.store.savePreflight(owned(run), replacement)).consent).toBeNull();
    expect(f.store.saveConsent(owned(run), consent)).toMatchObject({ status: "error", error: { code: "stale_preflight" } });
    expect(f.store.savePreflight(owned(run), preflight)).toMatchObject({ status: "error", error: { code: "stale_preflight" } });
    ok(f.store.invalidatePreflight(owned(run), NOW + 3));
    expect(f.store.savePreflight(owned(run), replacement)).toMatchObject({ status: "error", error: { code: "stale_preflight" } });
    f.reopen();
    expect(f.store.savePreflight(owned(run), preflight)).toMatchObject({ status: "error", error: { code: "stale_preflight" } });
  });

  it.each(["threadId", "runId", "generation", "environmentId", "hostId", "repositoryId", "root", "ref"] as const)("rejects a preflight with mismatched %s", (field) => {
    const f = databaseFixture();
    const run = prepare(f.store);
    const { preflight } = dataFor(run);
    if (field === "generation") preflight.binding.generation++;
    else if (field === "root") preflight.binding.comparison.repositoryRoot = "/different";
    else if (field === "ref") preflight.binding.comparison.selectedRef = "refs/heads/missing";
    else preflight.binding[field] = "different";
    expect(f.store.savePreflight(owned(run), preflight)).toMatchObject({ status: "error", error: { code: "invalid_selection" } });
    expect(f.store.getRun(run.threadId, run.runId)?.preflight).toBeNull();
  });

  it.each(["execution", "comparison", "preflightId", "timestamp"] as const)("requires consent matching authoritative %s", (field) => {
    const f = databaseFixture();
    const run = prepare(f.store);
    const { preflight } = dataFor(run);
    ok(f.store.savePreflight(owned(run), preflight));
    const consent = { schemaVersion: 1 as const, preflightId: preflight.preflightId, binding: structuredClone(preflight.binding), consentVersion: 1 as const, consentedAt: NOW + 2 };
    if (field === "execution") consent.binding.execution.model = "other";
    if (field === "comparison") consent.binding.comparison.headCommit = "f".repeat(40);
    if (field === "preflightId") consent.preflightId = "old";
    if (field === "timestamp") consent.consentedAt = NOW;
    expect(f.store.saveConsent(owned(run), consent)).toMatchObject({ status: "error", error: { code: "stale_preflight" } });
    expect(f.store.getRun(run.threadId, run.runId)?.consent).toBeNull();
  });

  it("requires consent, exact capture identity, and immutable capture binding", () => {
    const f = databaseFixture();
    let run = prepare(f.store);
    const data = dataFor(run);
    expect(f.store.bindCapture(owned(run), data.comparison, "f".repeat(64), NOW + 4)).toMatchObject({ status: "error", error: { code: "consent_changed" } });
    run = collect(f.store, run, data);
    const changed = structuredClone(data.comparison);
    changed.capture.comparison.targetCommit = "f".repeat(40);
    expect(f.store.bindCapture(owned(run), changed, "f".repeat(64), NOW + 5)).toMatchObject({ status: "error", error: { code: "consent_changed" } });
    changed.capture.comparison = data.comparison.capture.comparison;
    changed.capture.captureId = "another-capture";
    expect(f.store.bindCapture(owned(run), changed, "f".repeat(64), NOW + 5)).toMatchObject({ status: "error", error: { code: "capture_inconsistent" } });
    const returned = ok(f.store.bindCapture(owned(run), data.comparison, "f".repeat(64), NOW + 5));
    returned.comparison!.capture.manifest.files = [];
    expect(f.store.getRun(run.threadId, run.runId)?.comparison?.capture.manifest.files[0]?.pathId).toBe("p0");
    run = ok(f.store.invalidatePreflight(owned(run), NOW + 6));
    expect(run).toMatchObject({ state: "awaiting_consent", comparison: null, captureId: null, consent: null, configurationFingerprint: null });
    expect(f.store.saveConsent(owned(run), { schemaVersion: 1, preflightId: data.preflight.preflightId, binding: data.preflight.binding,
      consentVersion: 1, consentedAt: NOW + 7 })).toMatchObject({ status: "error", error: { code: "stale_preflight" } });
  });

  it("rejects inconsistent revision metadata before binding a capture", () => {
    const f = databaseFixture();
    const run = prepare(f.store);
    const data = dataFor(run);
    data.comparison.capture.manifest.files[0]!.revisionFingerprint = "0".repeat(64);
    expect(() => collect(f.store, run, data)).toThrow("capture_inconsistent");
    expect(f.store.getRun(run.threadId, run.runId)?.captureId).toBeNull();
  });

  it("binds worker ownership and rejects wrong-worker or wrong-capture candidates", () => {
    const f = databaseFixture();
    const { run, data } = ready(f.store);
    expect(f.store.saveCandidate(owned(run), "unrelated", run.captureId!, data.proposal)).toMatchObject({ status: "error", error: { code: "forbidden" } });
    expect(f.store.saveCandidate(owned(run), run.workerId!, "unrelated", data.proposal)).toMatchObject({ status: "error", error: { code: "forbidden" } });
    expect(f.store.invalidatePreflight(owned(run), NOW + 9)).toMatchObject({ status: "error", error: { code: "invalid_state" } });
    let other = prepare(f.store, "other", "another-thread");
    other = collect(f.store, other, dataFor(other));
    other = transition(f.store, other, "dispatching");
    expect(f.store.bindWorker(owned(other), run.workerId!, NOW + 9)).toMatchObject({ status: "error", error: { code: "forbidden" } });
    expect(f.store.getRun(other.threadId, other.runId)?.workerId).toBeNull();
  });

  it("keeps invalid candidates correctable without terminal failure", () => {
    const f = databaseFixture();
    const { run, data, input } = ready(f.store);
    const malformed = { ...data.proposal, rawSource: RAW };
    expect(f.store.saveCandidate(owned(run), run.workerId!, run.captureId!, malformed)).toMatchObject({ status: "error", error: { code: "invalid_report" } });
    expect(f.store.getCandidate(run.threadId, run.runId)).toEqual(data.proposal);
    const missing = { ...data.proposal, groups: [] };
    expect(validateCandidate(missing, data.context).state).toBe("invalid");
    ok(f.store.saveCandidate(owned(run), run.workerId!, run.captureId!, missing));
    const invalid = structuredClone(input);
    invalid.report.groups = [];
    expect(f.store.publish(invalid)).toMatchObject({ state: "rejected", error: { code: "invalid_report" } });
    expect(f.store.getRun(run.threadId, run.runId)?.state).toBe("validating");
    const running = transition(f.store, run, "running", NOW + 9);
    ok(f.store.saveCandidate(owned(running), running.workerId!, running.captureId!, data.proposal));
    transition(f.store, running, "validating", NOW + 10);
    input.report.publishedAt = NOW + 11;
    expect(f.store.publish(input)).toMatchObject({ state: "published" });
  });

  it.each(["canceled", "failed", "interrupted"] as const)("makes %s terminal before accepting late results", (state) => {
    const f = databaseFixture();
    const { run, data, input } = ready(f.store);
    const terminal = transition(f.store, run, state, NOW + 10);
    expect(terminal.preflight?.invalidatedAt).toBe(NOW + 10);
    expect(terminal.consent).toBeNull();
    expect(f.store.getCandidate(run.threadId, run.runId)).toBeNull();
    expect(f.store.publish(input)).toMatchObject({ state: "rejected", error: { code: "invalid_state" } });
    expect(f.store.saveCandidate(owned(run), run.workerId!, run.captureId!, data.proposal)).toMatchObject({ status: "error", error: { code: "invalid_state" } });
    expect(f.store.transition({ schemaVersion: 1, ...owned(run), expectedStates: [state], nextState: "running", at: NOW + 11, failure: null }))
      .toMatchObject({ state: "rejected", error: { code: "invalid_state" } });
    expect(f.store.getReport(run.threadId, input.report.reportId).state).toBe("unavailable");
  });

  it("rejects skipped states and direct completion without publication", () => {
    const f = databaseFixture();
    const run = prepare(f.store);
    for (const nextState of ["running", "validating", "completed"] as const) {
      expect(f.store.transition({ schemaVersion: 1, ...owned(run), expectedStates: ["prepared"], nextState, at: NOW + 1, failure: null }))
        .toMatchObject({ state: "rejected", error: { code: "invalid_state" } });
    }
    expect(f.store.getRun(run.threadId, run.runId)).toEqual(run);
  });

  it("publishes a deterministic complete empty capture without a worker", () => {
    const f = databaseFixture();
    const { run, input } = ready(f.store, "empty", "thread", NOW, true);
    expect(run.workerId).toBeNull();
    expect(f.store.getCandidate(run.threadId, run.runId)).toBeNull();
    expect(f.store.publish(input)).toMatchObject({ state: "published" });
    expect(f.store.getReport(run.threadId, input.report.reportId)).toMatchObject({ state: "available", report: { empty: true, groups: [],
      coverage: { collectedMetadataFiles: 0, suppliedTextFiles: 0, suppliedTextBytes: 0, analyzedPathIds: [] } } });
  });

  it("requires dispatch for nonempty or incompletely enumerated comparisons", () => {
    const f = databaseFixture();
    for (const incomplete of [false, true]) {
      let run = prepare(f.store, `run-${incomplete}`, `thread-${incomplete}`);
      const data = dataFor(run, incomplete);
      if (incomplete) {
        data.comparison.capture.manifest.completeness = "incomplete";
        data.comparison.capture.manifest.remainingCount = null;
        data.comparison.capture.manifest.limitsReached = ["manifest_entry_limit"];
      }
      run = collect(f.store, run, data);
      expect(f.store.transition({ schemaVersion: 1, ...owned(run), expectedStates: ["collecting"], nextState: "validating", at: NOW + 8, failure: null }))
        .toMatchObject({ state: "rejected", error: { code: "invalid_state" } });
    }
  });

  it("publishes atomically and returns one immutable report on duplicate submission", () => {
    const f = databaseFixture();
    const { run, data, input } = ready(f.store);
    expect(f.store.publish(input)).toEqual({ schemaVersion: 1, state: "published", reportId: input.report.reportId });
    expect(f.store.publish(input)).toEqual({ schemaVersion: 1, state: "already_published", reportId: input.report.reportId });
    const replacement = structuredClone(input);
    replacement.report.reportId = "competing-report";
    expect(f.store.publish(replacement)).toMatchObject({ state: "rejected", error: { code: "invalid_state" } });
    expect(f.store.getReport(run.threadId, replacement.report.reportId).state).toBe("unavailable");
    expect(f.store.getReport(run.threadId, input.report.reportId)).toEqual({ schemaVersion: 1, state: "available", report: input.report, comparison: data.comparison });
    expect(f.store.getRun(run.threadId, run.runId)).toMatchObject({ state: "completed", reportId: input.report.reportId, finishedAt: input.report.publishedAt, consent: null });
    expect(f.store.getCandidate(run.threadId, run.runId)).toBeNull();
    expect(f.store.getEvidence(run.threadId, input.report.reportId, "e0")).toEqual(data.evidence[0]);
  });

  it.each(["worker", "capture", "generation", "execution", "fingerprint", "repository", "timestamp"] as const)("rejects publication with a mismatched %s", (field) => {
    const f = databaseFixture();
    const { run, input } = ready(f.store);
    if (field === "worker") input.expectedWorkerId = "wrong-worker";
    if (field === "capture") { input.expectedCaptureId = "wrong-capture"; input.report.comparison.capture.captureId = "wrong-capture"; }
    if (field === "generation") { input.expectedGeneration++; input.report.generation++; }
    if (field === "execution") input.report.execution.model = "different";
    if (field === "fingerprint") input.report.comparison.capture.fingerprint = "0".repeat(64);
    if (field === "repository") input.report.comparison.repositoryId = "different";
    if (field === "timestamp") input.report.publishedAt = NOW;
    expect(f.store.publish(input).state).toBe("rejected");
    expect(f.store.getRun(run.threadId, run.runId)?.state).toBe("validating");
    expect(f.store.getReport(run.threadId, input.report.reportId).state).toBe("unavailable");
    expect(f.store.getCandidate(run.threadId, run.runId)).not.toBeNull();
  });

  it.each(["membership", "unknown", "coverage", "omissions", "range", "digest", "relationship", "mode", "duplicate-id", "investigation"] as const)("rejects structurally valid but inconsistent report %s", (field) => {
    const f = databaseFixture();
    const { run, data, input } = ready(f.store);
    if (field === "membership") input.report.unclassified = { files: [{ pathId: "p0" }], reason: "Duplicate classification." };
    if (field === "unknown") input.report.groups[0]!.crossReferences = ["missing"];
    if (field === "coverage") input.report.coverage.suppliedTextFiles = 0;
    if (field === "omissions") input.report.coverage.omittedFiles = 1;
    if (field === "range") input.report.evidence[0]!.range = { start: 1, end: 2 };
    if (field === "digest") input.report.evidence[0]!.digest = "0".repeat(64);
    if (field === "relationship") input.report.evidence[0]!.relationship = { kind: "unchanged", captureId: run.captureId! };
    if (field === "mode") input.report.evidence[0]!.mode = "100755";
    if (field === "duplicate-id") input.report.groups[0]!.questions[0]!.id = "group";
    if (field === "investigation") input.report.coverage.investigation = { ...data.proposal.investigation, completeness: "complete", additionalFilesRead: null };
    expect(f.store.publish(input).state).toBe("rejected");
    expect(f.store.getRun(run.threadId, run.runId)?.state).toBe("validating");
    expect(f.store.getReport(run.threadId, input.report.reportId).state).toBe("unavailable");
  });

  it("rolls report insertion back if the completed-run update fails", () => {
    const f = databaseFixture();
    const { run, data, input } = ready(f.store);
    f.db.exec("CREATE TRIGGER reject_completion BEFORE UPDATE ON hand_review_runs WHEN NEW.state = 'completed' BEGIN SELECT RAISE(ABORT, 'completion failure'); END");
    expect(f.store.publish(input)).toMatchObject({ state: "rejected", error: { code: "storage_error" } });
    expect(f.store.getReport(run.threadId, input.report.reportId).state).toBe("unavailable");
    expect(f.store.getRun(run.threadId, run.runId)).toEqual(run);
    expect(f.store.getCandidate(run.threadId, run.runId)).toEqual(data.proposal);
    f.reopen();
    expect(f.store.getRun(run.threadId, run.runId)).toEqual(run);
    f.db.exec("DROP TRIGGER reject_completion");
    expect(f.store.publish(input).state).toBe("published");
  });

  it("rejects stale generations while preserving historical results after a failed rerun", () => {
    const f = databaseFixture();
    const first = ready(f.store);
    expect(f.store.publish(first.input).state).toBe("published");
    const second = ready(f.store, "rerun", "thread", NOW + 20);
    expect(f.store.publish(first.input)).toMatchObject({ state: "rejected", error: { code: "stale_generation" } });
    transition(f.store, second.run, "failed", NOW + 30);
    expect(f.store.publish(second.input)).toMatchObject({ state: "rejected", error: { code: "invalid_state" } });
    expect(f.store.getReport("thread", first.input.report.reportId)).toMatchObject({ state: "available", report: first.input.report, comparison: first.data.comparison });
    expect(f.store.getCurrentRun("thread")).toMatchObject({ runId: "rerun", state: "failed", reportId: null, failure });
    expect(f.store.saveCandidate(owned(first.run), first.run.workerId!, first.run.captureId!, first.data.proposal))
      .toMatchObject({ status: "error", error: { code: "stale_generation" } });
  });

  it("reopens reports, candidates, nonterminal runs, and owned-worker cleanup metadata", () => {
    const f = databaseFixture();
    const completed = ready(f.store, "done", "first");
    expect(f.store.publish(completed.input).state).toBe("published");
    const active = ready(f.store, "active", "second");
    f.reopen();
    expect(f.store.getReport("first", completed.input.report.reportId)).toMatchObject({ state: "available", report: completed.input.report, comparison: completed.data.comparison });
    expect(f.store.getCandidate("second", "active")).toEqual(active.data.proposal);
    expect(f.store.listNonterminalRuns().map((run) => run.runId)).toEqual(["active"]);
    expect(f.store.listOwnedWorkers()).toEqual([
      { threadId: "first", runId: "done", workerId: "worker-done", state: "active" },
      { threadId: "second", runId: "active", workerId: "worker-active", state: "active" },
    ]);
    const interrupted = transition(f.store, active.run, "interrupted", NOW + 11);
    ok(f.store.setWorkerState(owned(interrupted), "stopping", NOW + 12));
    ok(f.store.setWorkerState(owned(interrupted), "archived", NOW + 13));
    expect(f.store.setWorkerState(owned(interrupted), "active", NOW + 14)).toMatchObject({ status: "error", error: { code: "invalid_state" } });
    expect(f.store.setWorkerState({ ...owned(interrupted), expectedGeneration: 99 }, "archived", NOW + 14))
      .toMatchObject({ status: "error", error: { code: "stale_generation" } });
    expect(f.store.listOwnedWorkers().map((worker) => worker.runId)).toEqual(["done"]);
    expect(f.store.publish(active.input).state).toBe("rejected");
  });

  it("allows historical worker cleanup without granting historical publication ownership", () => {
    const f = databaseFixture();
    const first = ready(f.store);
    transition(f.store, first.run, "canceled", NOW + 10);
    prepare(f.store, "new", "thread", NOW + 11);
    expect(ok(f.store.setWorkerState(owned(first.run), "stopped", NOW + 12)).workerState).toBe("stopped");
    expect(f.store.publish(first.input)).toMatchObject({ state: "rejected", error: { code: "stale_generation" } });
  });

  it("deletes report, evidence, and manifest atomically while retaining its completed anchor and tombstone", () => {
    const f = databaseFixture();
    const { run, input } = ready(f.store);
    expect(f.store.publish(input).state).toBe("published");
    f.db.exec("CREATE TRIGGER reject_deletion BEFORE UPDATE ON hand_review_runs WHEN json_extract(NEW.payload, '$.comparison') IS NULL BEGIN SELECT RAISE(ABORT, 'deletion failure'); END");
    expect(f.store.deleteReport("thread", input.report.reportId, NOW + 10)).toMatchObject({ status: "error", error: { code: "storage_error" } });
    expect(f.store.getReport("thread", input.report.reportId).state).toBe("available");
    expect(f.store.getEvidence("thread", input.report.reportId, "e0")).not.toBeNull();
    f.db.exec("DROP TRIGGER reject_deletion");
    const deleted = ok(f.store.deleteReport("thread", input.report.reportId, NOW + 11));
    expect(deleted).toEqual({ schemaVersion: 1, reportId: input.report.reportId, deletedAt: NOW + 11 });
    expect(ok(f.store.deleteReport("thread", input.report.reportId, NOW + 12))).toEqual(deleted);
    expect(f.store.getRun("thread", run.runId)).toMatchObject({ state: "completed", reportId: input.report.reportId, comparison: null,
      captureId: null, preflight: null, consent: null, repositories: [], selection: null, execution: null, configurationFingerprint: null });
    expect(f.store.getEvidence("thread", input.report.reportId, "e0")).toBeNull();
    expect(f.store.getCandidate("thread", run.runId)).toBeNull();
    expect(f.store.publish(input).state).toBe("rejected");
    const { payload } = z.strictObject({ payload: z.string() }).parse(
      f.db.prepare("SELECT payload FROM hand_review_runs WHERE run_id = ?").get(run.runId));
    expect(payload).not.toContain("src/change.ts");
    expect(payload).not.toContain(input.report.evidence[0]!.digest);
    f.reopen();
    expect(f.store.getReport("thread", input.report.reportId)).toEqual({ schemaVersion: 1, state: "deleted", reportId: input.report.reportId,
      deletedAt: NOW + 11, description: "Review report deleted." });
    expect(f.store.getRun("thread", run.runId)?.state).toBe("completed");
  });

  it("does not persist admitted source or extra source, patch, prompt, or investigation fields", () => {
    const f = databaseFixture();
    const { run, data, input } = ready(f.store);
    for (const field of ["source", "patch", "prompt", "investigationOutput"]) {
      const proposal = { ...data.proposal, [field]: RAW };
      expect(f.store.saveCandidate(owned(run), run.workerId!, run.captureId!, proposal).status).toBe("error");
    }
    expect(f.store.publish(input).state).toBe("published");
    const payloads = [
      ...f.db.prepare("SELECT payload AS value FROM hand_review_runs").all(),
      ...f.db.prepare("SELECT proposal AS value FROM hand_review_candidates").all(),
      ...f.db.prepare("SELECT payload AS value FROM hand_review_reports").all(),
    ] as { value: string }[];
    for (const { value } of payloads) expect(value).not.toContain("STORAGE_PRIVATE_SOURCE_SENTINEL");
    expect(f.store.getReport(run.threadId, input.report.reportId)).toMatchObject({ state: "available", comparison: data.comparison });
  });

  it("enforces thread ownership for reports, evidence, candidates, and mutations", () => {
    const f = databaseFixture();
    const { run, data, input } = ready(f.store);
    expect(f.store.publish(input).state).toBe("published");
    expect(f.store.getRun("unrelated", run.runId)).toBeNull();
    expect(f.store.getReport("unrelated", input.report.reportId).state).toBe("unavailable");
    expect(f.store.getEvidence("unrelated", input.report.reportId, "e0")).toBeNull();
    expect(f.store.getCandidate("unrelated", run.runId)).toBeNull();
    expect(f.store.deleteReport("unrelated", input.report.reportId, NOW + 10)).toMatchObject({ status: "error", error: { code: "not_found" } });
    expect(f.store.saveCandidate({ ...owned(run), threadId: "unrelated" }, run.workerId!, run.captureId!, data.proposal))
      .toMatchObject({ status: "error", error: { code: "not_found" } });
    expect(f.store.getReport("thread", input.report.reportId).state).toBe("available");
  });

  it("prunes failed metadata at the exact thirty-day boundary without expiring reports or tombstones", () => {
    const f = databaseFixture();
    const now = NOW + 31 * DAY;
    const cutoff = now - 30 * DAY;
    const kept = ready(f.store, "kept-report", "completed");
    expect(f.store.publish(kept.input).state).toBe("published");
    const deleted = ready(f.store, "deleted-report", "deleted");
    expect(f.store.publish(deleted.input).state).toBe("published");
    ok(f.store.deleteReport("deleted", deleted.input.report.reportId, NOW + 10));
    const old = prepare(f.store, "old", "old-thread");
    transition(f.store, old, "failed", cutoff - 1);
    const boundary = prepare(f.store, "boundary", "boundary-thread");
    transition(f.store, boundary, "interrupted", cutoff);
    const canceled = prepare(f.store, "canceled", "canceled-thread");
    transition(f.store, canceled, "canceled", cutoff);
    const fresh = prepare(f.store, "fresh", "fresh-thread");
    transition(f.store, fresh, "failed", cutoff + 1);
    const active = prepare(f.store, "still-active", "active-thread");
    expect(f.store.pruneFailedRuns(now)).toBe(3);
    expect(f.store.getRun("old-thread", "old")).toBeNull();
    expect(f.store.getRun("boundary-thread", "boundary")).toBeNull();
    expect(f.store.getRun("canceled-thread", "canceled")).toBeNull();
    expect(f.store.getRun("fresh-thread", "fresh")?.state).toBe("failed");
    expect(f.store.getRun("active-thread", "still-active")).toEqual(active);
    expect(f.store.getReport("completed", kept.input.report.reportId).state).toBe("available");
    expect(f.store.getReport("deleted", deleted.input.report.reportId).state).toBe("deleted");
    expect(prepare(f.store, "after-prune", "old-thread", now).generation).toBe(2);
    expect(f.store.pruneFailedRuns(now)).toBe(0);
  });

  it("prunes expired failures on startup and subsequent preparation", () => {
    const f = databaseFixture();
    const oldAt = NOW - 31 * DAY;
    const historical = ready(f.store, "historical", "historical-thread", oldAt);
    expect(f.store.publish(historical.input).state).toBe("published");
    const first = prepare(f.store, "expired-startup", "startup-thread", oldAt);
    transition(f.store, first, "failed", oldAt + 10);
    f.reopen();
    expect(f.store.getRun("startup-thread", first.runId)).toBeNull();
    expect(f.store.getReport("historical-thread", historical.input.report.reportId).state).toBe("available");
    const next = prepare(f.store, "expired-prepare", "prepare-thread", oldAt);
    transition(f.store, next, "failed", oldAt + 10);
    expect(prepare(f.store, "replacement", "prepare-thread", NOW).generation).toBe(2);
    expect(f.store.getRun("prepare-thread", next.runId)).toBeNull();
  });

  it("deletes all generations and tombstones only for the deleted thread", () => {
    const f = databaseFixture();
    const first = ready(f.store);
    expect(f.store.publish(first.input).state).toBe("published");
    ok(f.store.deleteReport("thread", first.input.report.reportId, NOW + 10));
    const second = ready(f.store, "second", "thread", NOW + 20);
    expect(f.store.publish(second.input).state).toBe("published");
    const third = ready(f.store, "third", "thread", NOW + 40);
    const other = ready(f.store, "other", "other-thread");
    expect(f.store.publish(other.input).state).toBe("published");
    f.db.exec("CREATE TRIGGER reject_thread_delete BEFORE DELETE ON hand_review_runs WHEN OLD.thread_id = 'thread' BEGIN SELECT RAISE(ABORT, 'delete failure'); END");
    expect(() => f.store.deleteThread("thread")).toThrow();
    expect(f.store.getCandidate("thread", third.run.runId)).toEqual(third.data.proposal);
    expect(f.store.getReport("thread", second.input.report.reportId).state).toBe("available");
    f.db.exec("DROP TRIGGER reject_thread_delete");
    f.store.deleteThread("thread");
    f.reopen();
    expect(f.store.getCurrentRun("thread")).toBeNull();
    for (const runId of [first.run.runId, second.run.runId, third.run.runId]) expect(f.store.getRun("thread", runId)).toBeNull();
    expect(f.store.getReport("thread", first.input.report.reportId).state).toBe("unavailable");
    expect(f.store.getReport("thread", second.input.report.reportId).state).toBe("unavailable");
    expect(f.store.getCandidate("thread", third.run.runId)).toBeNull();
    expect(f.store.getReport("other-thread", other.input.report.reportId).state).toBe("available");
    expect(f.store.listOwnedWorkers().map((worker) => worker.threadId)).toEqual(["other-thread"]);
  });

  it("stops database use on disposal without closing the host-owned handle", () => {
    const f = databaseFixture();
    const run = prepare(f.store);
    f.store.dispose();
    expect(() => f.store.getRun(run.threadId, run.runId)).toThrow("disposed");
    expect(f.store.invalidatePreflight(owned(run), NOW + 1)).toMatchObject({ status: "error", error: { code: "storage_error" } });
    expect(f.db.open).toBe(true);
    expect(createStore(storageFor(f.db)).getRun(run.threadId, run.runId)).toEqual(run);
  });
});

describe("retained capture and evidence invariants", () => {
  it("publishes explicitly unclassified omitted material without claiming analyzed text", () => {
    const f = databaseFixture();
    const { run, data, input } = ready(f.store, "omitted", "thread", NOW, false, (data) => {
      const file = data.comparison.capture.manifest.files[0]!;
      file.textItemIds = []; file.omissionReasons = ["initial_text_limit"];
      file.revision.final.content = { state: "omitted", reason: "initial_text_limit", digest: null, byteLength: null };
      file.revisionFingerprint = createHash("sha256").update(JSON.stringify(file.revision)).digest("hex");
      data.items = []; data.evidence = [];
      data.proposal.groups = []; data.proposal.evidenceRequests = []; data.proposal.analyzedPathIds = [];
      data.proposal.unclassified = { files: [{ pathId: "p0" }], reason: "Text was omitted before analysis." };
    });
    expect(validateCandidate(data.proposal, data.context).state).toBe("valid");
    const forged = structuredClone(input);
    forged.report.coverage.analyzedPathIds = ["p0"];
    const forgedCandidate = { ...data.proposal, analyzedPathIds: ["p0"] };
    ok(f.store.saveCandidate(owned(run), run.workerId!, run.captureId!, forgedCandidate));
    expect(f.store.publish(forged)).toMatchObject({ state: "rejected", error: { code: "invalid_report" } });
    ok(f.store.saveCandidate(owned(run), run.workerId!, run.captureId!, data.proposal));
    expect(f.store.publish(input).state).toBe("published");
    expect(f.store.getReport("thread", input.report.reportId)).toMatchObject({ state: "available", report: {
      groups: [], unclassified: data.proposal.unclassified,
      coverage: { analyzedPathIds: [], metadataOnlyFiles: 1, omittedFiles: 1, suppliedTextFiles: 0, suppliedTextBytes: 0,
        omissions: [{ reason: "initial_text_limit", files: 1 }] },
    } });
  });

  it("retains a manifest larger than the independent report budget without embedding it in the report", () => {
    const f = databaseFixture();
    const { data, input } = ready(f.store, "large-manifest", "thread", NOW, false, (data) => {
      const template = data.comparison.capture.manifest.files[0]!;
      const files = Array.from({ length: 256 }, (_, index) => {
        const file = structuredClone(template);
        file.pathId = `p${index.toString(36)}`;
        file.path = `src/${"x".repeat(1024)}-${index}.ts`;
        file.revision.newPath = file.path;
        file.textItemIds = []; file.omissionReasons = ["initial_file_limit"];
        file.revision.final.content = { state: "omitted", reason: "initial_file_limit", digest: null, byteLength: null };
        file.revisionFingerprint = createHash("sha256").update(JSON.stringify(file.revision)).digest("hex");
        return file;
      });
      data.comparison.capture.manifest.files = files;
      data.comparison.capture.manifest.limitsReached = ["initial_file_limit"];
      data.items = []; data.evidence = [];
      data.proposal.groups = []; data.proposal.evidenceRequests = []; data.proposal.analyzedPathIds = [];
      data.proposal.unclassified = { files: files.map(({ pathId }) => ({ pathId })), reason: "Collection omitted text after reaching the initial file budget." };
    });
    expect(Buffer.byteLength(JSON.stringify(data.comparison.capture.manifest))).toBeGreaterThan(512 * 1024);
    expect(Buffer.byteLength(JSON.stringify(input.report))).toBeLessThan(512 * 1024);
    expect(validateCandidate(data.proposal, data.context).state).toBe("valid");
    expect(f.store.publish(input).state).toBe("published");
    f.reopen();
    expect(f.store.getReport("thread", input.report.reportId)).toMatchObject({ state: "available", report: input.report, comparison: data.comparison });
  });

  it("persists unavailable evidence outcomes but never allows unavailable evidence to support citations", () => {
    const f = databaseFixture();
    const { run, data, input } = ready(f.store, "unavailable", "thread", NOW, false, (data) => {
      data.evidence[0]!.validation = "unavailable";
      data.evidence[0]!.unavailableReason = "Captured source is no longer available.";
      data.proposal.groups[0]!.questions[0]!.references = [];
    });
    expect(validateCandidate(data.proposal, data.context).state).toBe("valid");
    const cited = structuredClone(input);
    cited.report.groups[0]!.questions[0]!.references = data.proposal.evidenceRequests;
    const proposal = structuredClone(data.proposal);
    proposal.groups[0]!.questions[0]!.references = data.proposal.evidenceRequests;
    ok(f.store.saveCandidate(owned(run), run.workerId!, run.captureId!, proposal));
    expect(f.store.publish(cited)).toMatchObject({ state: "rejected", error: { code: "invalid_evidence" } });
    ok(f.store.saveCandidate(owned(run), run.workerId!, run.captureId!, data.proposal));
    expect(f.store.publish(input).state).toBe("published");
    f.reopen();
    expect(f.store.getEvidence("thread", input.report.reportId, "e0")).toMatchObject({ validation: "unavailable", unavailableReason: "Captured source is no longer available." });
  });

  it("preserves evidence-backed unchanged Influence independently of captured source scratch", () => {
    const f = databaseFixture();
    const { data, input } = ready(f.store, "influence", "thread", NOW, false, (data) => {
      const entry = evidenceMetadataSchema.parse({ ...data.evidence[0]!, evidenceId: "consumer", path: "src/consumer.ts",
        role: "dependency", relationship: { kind: "unchanged", captureId: data.comparison.capture.captureId } });
      const { schemaVersion, evidenceId, path, side, digest, range, role, relationship } = entry;
      const reference = { schemaVersion, evidenceId, path, side, digest, range, role, relationship };
      data.evidence.push(entry); data.proposal.evidenceRequests.push(reference);
      data.proposal.investigation = { completeness: "incomplete", additionalFilesRead: 1, additionalTextBytes: entry.byteLength,
        elapsedMilliseconds: 10, limitsReached: [], unfinishedWork: ["Inspect additional consumers."] };
      data.proposal.groups[0]!.influence.push({ id: "influence", observedDependency: "The consumer imports the changed value.",
        possibleConsequence: "The displayed output may change.", recommendation: "Confirm the consumer's expectations.",
        uncertainty: "Runtime coverage remains incomplete.", references: [reference] });
    });
    expect(validateCandidate(data.proposal, data.context).state).toBe("valid");
    expect(f.store.publish(input).state).toBe("published");
    f.reopen();
    expect(f.store.getEvidence("thread", input.report.reportId, "consumer")).toEqual(data.evidence[1]);
    expect(f.store.getReport("thread", input.report.reportId)).toMatchObject({ state: "available", report: { groups: data.proposal.groups } });
  });

  it("does not partially complete a run when another report already owns the requested report ID", () => {
    const f = databaseFixture();
    const first = ready(f.store, "first", "first-thread");
    expect(f.store.publish(first.input).state).toBe("published");
    const second = ready(f.store, "second", "second-thread");
    second.input.report.reportId = first.input.report.reportId;
    expect(f.store.publish(second.input)).toMatchObject({ state: "rejected", error: { code: "storage_error" } });
    expect(f.store.getRun("second-thread", "second")?.state).toBe("validating");
    expect(f.store.getCandidate("second-thread", "second")).toEqual(second.data.proposal);
    expect(f.store.getReport("first-thread", first.input.report.reportId)).toMatchObject({ state: "available", report: first.input.report });
    second.input.report.reportId = "second-report";
    expect(f.store.publish(second.input).state).toBe("published");
  });
});

describe("server-owned initial navigation evidence", () => {
  it.each([true, false])("retains additional initial source metadata when the candidate cites source: %s", (citesSource) => {
    const f = databaseFixture();
    const { run, input } = ready(f.store, "initial", "thread", NOW, false, (data) => {
      if (!citesSource) {
        data.proposal.evidenceRequests = [];
        data.proposal.groups[0]!.questions[0]!.references = [];
      }
    });
    const initial = { ...input.report.evidence[0]!, evidenceId: "initial-p0" };
    input.report.evidence.push(initial);
    expect(f.store.publish(input)).toMatchObject({ state: "published", reportId: input.report.reportId });
    expect(f.store.publish(input)).toMatchObject({ state: "already_published", reportId: input.report.reportId });
    expect(f.store.getEvidence("thread", input.report.reportId, initial.evidenceId)).toEqual(initial);
    f.reopen();
    expect(f.store.getReport("thread", input.report.reportId)).toMatchObject({ state: "available", report: input.report });
    expect(f.store.getEvidence("thread", input.report.reportId, initial.evidenceId)).toEqual(initial);
    ok(f.store.deleteReport("thread", input.report.reportId, NOW + 10));
    expect(f.store.getEvidence("thread", input.report.reportId, initial.evidenceId)).toBeNull();
    expect(f.store.getRun("thread", run.runId)).toMatchObject({ state: "completed", reportId: input.report.reportId, comparison: null });
  });

  it.each(["capture", "pathId", "path", "side", "digest", "mode", "size", "unavailable", "unchanged", "omitted", "unadmitted"] as const)(
    "rejects additional initial metadata with an invalid %s binding", (field) => {
      const f = databaseFixture();
      const { run, data, input } = ready(f.store, "invalid-initial", "thread", NOW, false, (data) => {
        if (field === "omitted") {
          const file = data.comparison.capture.manifest.files[0]!;
          file.changeKind = "modified"; file.origin = "tracked"; file.revision.oldPath = file.path;
          file.revision.base = { mode: "100644", content: { state: "omitted", reason: "initial_text_limit",
            digest: data.evidence[0]!.digest, byteLength: data.evidence[0]!.byteLength } };
          file.omissionReasons = ["initial_text_limit"];
          file.revisionFingerprint = createHash("sha256").update(JSON.stringify(file.revision)).digest("hex");
          data.proposal.analyzedPathIds = [];
        }
        if (field === "unadmitted") {
          const file = structuredClone(data.comparison.capture.manifest.files[0]!);
          file.pathId = "p1"; file.path = "src/not-admitted.ts"; file.revision.newPath = file.path;
          file.textItemIds = []; file.omissionReasons = ["initial_file_limit"];
          file.revisionFingerprint = createHash("sha256").update(JSON.stringify(file.revision)).digest("hex");
          data.comparison.capture.manifest.files.push(file);
          data.proposal.unclassified = { files: [{ pathId: "p1" }], reason: "This source was not supplied." };
        }
      });
      const extra = structuredClone(input.report.evidence[0]!);
      extra.evidenceId = "unrequested";
      if (field === "capture") extra.captureId = "wrong-capture";
      if (field === "pathId") extra.relationship = { kind: "changed", pathId: "missing" };
      if (field === "path") extra.path = "src/wrong.ts";
      if (field === "side" || field === "omitted") extra.side = "base";
      if (field === "digest") extra.digest = "0".repeat(64);
      if (field === "mode") extra.mode = "100755";
      if (field === "size") extra.byteLength++;
      if (field === "unavailable") { extra.validation = "unavailable"; extra.unavailableReason = "Source unavailable."; }
      if (field === "unchanged") {
        extra.path = "src/consumer.ts";
        extra.relationship = { kind: "unchanged", captureId: run.captureId! };
      }
      if (field === "unadmitted") { extra.path = "src/not-admitted.ts"; extra.relationship = { kind: "changed", pathId: "p1" }; }
      input.report.evidence.push(extra);
      expect(f.store.publish(input)).toMatchObject({ state: "rejected", error: { code: "invalid_evidence" } });
      expect(f.store.getRun("thread", run.runId)?.state).toBe("validating");
      expect(f.store.getCandidate("thread", run.runId)).toEqual(data.proposal);
      expect(f.store.getReport("thread", input.report.reportId).state).toBe("unavailable");
    });

  it("still requires every accepted candidate request to match the published evidence exactly", () => {
    const f = databaseFixture();
    const { run, data, input } = ready(f.store);
    const initial = { ...input.report.evidence[0]!, evidenceId: "initial-p0" };
    const missing = structuredClone(input);
    missing.report.evidence = [initial];
    expect(f.store.publish(missing)).toMatchObject({ state: "rejected", error: { code: "invalid_report" } });
    const changed = structuredClone(input);
    changed.report.evidence[0]!.role = "dependency";
    changed.report.evidence.push(initial);
    expect(f.store.publish(changed)).toMatchObject({ state: "rejected", error: { code: "invalid_report" } });
    expect(f.store.getCandidate("thread", run.runId)).toEqual(data.proposal);
    expect(f.store.getRun("thread", run.runId)?.state).toBe("validating");
  });

  it("preserves duplicate-ID rejection for both candidate requests and additional initial evidence", () => {
    const f = databaseFixture();
    const { run, data, input } = ready(f.store);
    const duplicatedRequest = structuredClone(data.proposal);
    duplicatedRequest.evidenceRequests.push(structuredClone(duplicatedRequest.evidenceRequests[0]!));
    ok(f.store.saveCandidate(owned(run), run.workerId!, run.captureId!, duplicatedRequest));
    expect(f.store.publish(input)).toMatchObject({ state: "rejected", error: { code: "invalid_report" } });
    ok(f.store.saveCandidate(owned(run), run.workerId!, run.captureId!, data.proposal));
    input.report.evidence.push(structuredClone(input.report.evidence[0]!));
    expect(f.store.publish(input)).toMatchObject({ state: "rejected", error: { code: "invalid_evidence" } });
    expect(f.store.getRun("thread", run.runId)?.state).toBe("validating");
    expect(f.store.getReport("thread", input.report.reportId).state).toBe("unavailable");
  });
});

describe("late spawn ownership", () => {
  it.each(["canceled", "failed", "interrupted"] as const)("records a returned worker after %s and a newer generation without reactivating the old run", async (state) => {
    const f = databaseFixture();
    const prepared = prepare(f.store);
    const data = dataFor(prepared);
    const dispatching = transition(f.store, collect(f.store, prepared, data), "dispatching", NOW + 5);
    const spawn = Promise.withResolvers<string>();
    const binding = spawn.promise.then((workerId) => f.store.bindWorker(owned(dispatching), workerId, NOW + 8));
    const terminal = transition(f.store, dispatching, state, NOW + 6);
    const newer = prepare(f.store, "newer", "thread", NOW + 7);
    spawn.resolve("late-worker");
    const recorded = ok(await binding);
    expect(recorded).toMatchObject({ runId: dispatching.runId, generation: dispatching.generation, state, workerId: "late-worker",
      workerState: "stopping", finishedAt: terminal.finishedAt, failure: terminal.failure, consent: null,
      preflight: { invalidatedAt: NOW + 6 } });
    expect(recorded.comparison).toEqual(data.comparison);
    expect(f.store.getCurrentRun("thread")).toEqual(newer);
    expect(f.store.listOwnedWorkers()).toEqual([{ runId: dispatching.runId, threadId: "thread", workerId: "late-worker", state: "stopping" }]);
    expect(f.store.saveCandidate(owned(dispatching), "late-worker", dispatching.captureId!, data.proposal))
      .toMatchObject({ status: "error", error: { code: "stale_generation" } });
    f.reopen();
    expect(f.store.getRun("thread", dispatching.runId)).toEqual(recorded);
    const archived = ok(f.store.setWorkerState(owned(dispatching), "archived", NOW + 9));
    expect(ok(f.store.bindWorker(owned(dispatching), "late-worker", NOW + 10))).toEqual(archived);
    expect(f.store.getCurrentRun("thread")).toEqual(newer);
    expect(f.store.listOwnedWorkers()).toEqual([]);
  });

  it("rejects wrong generations, replacement worker IDs, and workers already owned by another run", () => {
    const f = databaseFixture();
    const prepared = prepare(f.store);
    const data = dataFor(prepared);
    const dispatching = transition(f.store, collect(f.store, prepared, data), "dispatching", NOW + 5);
    transition(f.store, dispatching, "canceled", NOW + 6);
    prepare(f.store, "newer", "thread", NOW + 7);
    expect(f.store.bindWorker({ ...owned(dispatching), expectedGeneration: dispatching.generation + 1 }, "late-worker", NOW + 8))
      .toMatchObject({ status: "error", error: { code: "stale_generation" } });
    expect(f.store.bindWorker({ ...owned(dispatching), threadId: "wrong-thread" }, "late-worker", NOW + 8))
      .toMatchObject({ status: "error", error: { code: "not_found" } });
    const other = ready(f.store, "other", "other-thread");
    expect(f.store.bindWorker(owned(dispatching), other.run.workerId!, NOW + 8))
      .toMatchObject({ status: "error", error: { code: "forbidden" } });
    expect(f.store.getRun("thread", dispatching.runId)?.workerId).toBeNull();
    const recorded = ok(f.store.bindWorker(owned(dispatching), "late-worker", NOW + 9));
    expect(f.store.bindWorker(owned(dispatching), "replacement-worker", NOW + 10))
      .toMatchObject({ status: "error", error: { code: "invalid_state" } });
    expect(f.store.getRun("thread", dispatching.runId)).toEqual(recorded);
    expect(f.store.getRun("other-thread", other.run.runId)?.workerId).toBe(other.run.workerId);
  });

  it("does not grant active binding without consent and dispatch or terminal binding without a captured identity", () => {
    const f = databaseFixture();
    let run = prepare(f.store);
    const data = dataFor(run);
    expect(f.store.bindWorker(owned(run), "worker", NOW + 1)).toMatchObject({ status: "error", error: { code: "consent_changed" } });
    run = collect(f.store, run, data);
    expect(f.store.bindWorker(owned(run), "worker", NOW + 5)).toMatchObject({ status: "error", error: { code: "invalid_state" } });
    run = transition(f.store, run, "dispatching", NOW + 5);
    const bound = ok(f.store.bindWorker(owned(run), "worker", NOW + 6));
    expect(bound.workerState).toBe("active");
    expect(ok(f.store.bindWorker(owned(run), "worker", NOW + 7))).toEqual(bound);
    const unbound = transition(f.store, prepare(f.store, "uncaptured", "another-thread"), "canceled", NOW + 6);
    expect(f.store.bindWorker(owned(unbound), "late-uncaptured", NOW + 7)).toMatchObject({ status: "error", error: { code: "invalid_state" } });
    expect(f.store.getRun("another-thread", "uncaptured")?.workerId).toBeNull();
  });

  it("never adds workers to completed runs or reactivates an existing completed worker", () => {
    const f = databaseFixture();
    const empty = ready(f.store, "empty", "empty-thread", NOW, true);
    expect(f.store.publish(empty.input).state).toBe("published");
    expect(f.store.bindWorker(owned(empty.run), "late-empty", NOW + 10)).toMatchObject({ status: "error", error: { code: "invalid_state" } });
    const completed = ready(f.store, "completed", "completed-thread");
    expect(f.store.publish(completed.input).state).toBe("published");
    const archived = ok(f.store.setWorkerState(owned(completed.run), "archived", NOW + 10));
    expect(ok(f.store.bindWorker(owned(completed.run), completed.run.workerId!, NOW + 11))).toEqual(archived);
    expect(f.store.bindWorker(owned(completed.run), "replacement-worker", NOW + 12)).toMatchObject({ status: "error", error: { code: "invalid_state" } });
    expect(f.store.getRun("completed-thread", completed.run.runId)).toEqual(archived);
  });
});

describe("initial evidence and terminal binding safeguards", () => {
  it("does not turn undeclared navigation metadata into supporting evidence for a candidate citation", () => {
    const f = databaseFixture();
    const { run, data, input } = ready(f.store, "undeclared", "thread", NOW, false, (data) => {
      data.proposal.evidenceRequests = [];
    });
    expect(f.store.publish(input)).toMatchObject({ state: "rejected", error: { code: "invalid_evidence" } });
    expect(f.store.getRun("thread", run.runId)?.state).toBe("validating");
    data.proposal.groups[0]!.questions[0]!.references = [];
    ok(f.store.saveCandidate(owned(run), run.workerId!, run.captureId!, data.proposal));
    input.report.groups[0]!.questions[0]!.references = [];
    expect(f.store.publish(input).state).toBe("published");
    expect(f.store.getEvidence("thread", input.report.reportId, "e0")).toEqual(data.evidence[0]);
  });

  it("records stopping rather than active when the same bound worker returns after cancellation", () => {
    const f = databaseFixture();
    const { run } = ready(f.store);
    transition(f.store, run, "canceled", NOW + 10);
    const recorded = ok(f.store.bindWorker(owned(run), run.workerId!, NOW + 11));
    expect(recorded).toMatchObject({ state: "canceled", workerState: "stopping", finishedAt: NOW + 10, consent: null });
    expect(ok(f.store.bindWorker(owned(run), run.workerId!, NOW + 12))).toEqual(recorded);
    const stopped = ok(f.store.setWorkerState(owned(run), "stopped", NOW + 13));
    expect(ok(f.store.bindWorker(owned(run), run.workerId!, NOW + 14))).toEqual(stopped);
  });
});
