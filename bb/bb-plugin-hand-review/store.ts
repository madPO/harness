import { z } from "zod";
import { createHash } from "node:crypto";
import {
  TERMINAL_RUN_STATES, runSchema, idSchema, timestampSchema, digestSchema,
  preflightRecordSchema, consentRecordSchema, comparisonIdentitySchema,
  reportProposalSchema, publicationRequestSchema, transitionRequestSchema, serializedBytes,
  reportLookupSchema, reportSchema, workerStateSchema,
  type StoreFactory, type Run, type OwnedRunRequest, type ReviewError, type Outcome,
  type ReviewStore, type ReportComparison, type ComparisonIdentity, type ReviewReport, type ReportLookup,
} from "./contract";

// Migration positions are durable identifiers. Append new statements; never reorder these.
const migrations = [
  `CREATE TABLE hand_review_threads (
    thread_id TEXT PRIMARY KEY, generation INTEGER NOT NULL, current_run_id TEXT NOT NULL
  )`,
  `CREATE TABLE hand_review_runs (
    run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, generation INTEGER NOT NULL,
    state TEXT NOT NULL, finished_at INTEGER, payload TEXT NOT NULL,
    UNIQUE(thread_id, generation)
  )`,
  `CREATE INDEX hand_review_runs_thread ON hand_review_runs(thread_id)`,
  `CREATE TABLE hand_review_candidates (
    run_id TEXT PRIMARY KEY, proposal TEXT NOT NULL
  )`,
  `CREATE TABLE hand_review_reports (
    report_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, run_id TEXT NOT NULL UNIQUE,
    payload TEXT, deleted_at INTEGER,
    CHECK ((payload IS NULL) = (deleted_at IS NOT NULL))
  )`,
  `CREATE INDEX hand_review_reports_thread ON hand_review_reports(thread_id)`,
  `CREATE TABLE hand_review_preflight_ids (preflight_id TEXT PRIMARY KEY, run_id TEXT NOT NULL)`,
  `INSERT INTO hand_review_preflight_ids (preflight_id, run_id)
    SELECT json_extract(payload, '$.preflight.preflightId'), run_id FROM hand_review_runs
    WHERE json_extract(payload, '$.preflight.preflightId') IS NOT NULL`,
];
const ownedSchema = z.strictObject({ threadId: idSchema, runId: idSchema, expectedGeneration: z.number().int().nonnegative() });
const rowSchema = z.strictObject({
  run_id: idSchema, thread_id: idSchema, generation: z.number().int().nonnegative(),
  state: z.string(), finished_at: timestampSchema.nullable(), payload: z.string(),
});
const reportRowSchema = z.strictObject({
  report_id: idSchema, thread_id: idSchema, run_id: idSchema, payload: z.string().nullable(), deleted_at: timestampSchema.nullable(),
});
const canonical = (value: unknown): string => JSON.stringify(value, (_key, entry: unknown) => {
  if (entry !== null && typeof entry === "object" && !Array.isArray(entry)) {
    return Object.fromEntries(Object.entries(entry).sort(([a], [b]) => a.localeCompare(b)));
  }
  return entry;
});
const same = (left: unknown, right: unknown): boolean => canonical(left) === canonical(right);

class Rejection extends Error {
  constructor(readonly code: ReviewError["code"], message: string, readonly retryable = false) { super(message); }
}
function errorResult(error: unknown): ReviewError {
  return error instanceof Rejection
    ? { schemaVersion: 1, code: error.code, message: error.message, retryable: error.retryable }
    : { schemaVersion: 1, code: "storage_error", message: "Review storage could not complete this operation.", retryable: false };
}
function decode<S extends z.ZodType>(schema: S, text: string): z.infer<S> {
  try { return schema.parse(JSON.parse(text)); }
  catch { throw new Rejection("storage_error", "Stored review metadata is malformed."); }
}
function summary(comparison: ComparisonIdentity): ReportComparison {
  const capture = comparison.capture;
  return {
    schemaVersion: 1, environmentId: comparison.environmentId, hostId: comparison.hostId,
    repositoryId: comparison.repositoryId, capture: {
      schemaVersion: 1, captureId: capture.captureId, comparison: capture.comparison, capturedAt: capture.capturedAt,
      fingerprint: capture.fingerprint, manifestCompleteness: capture.manifest.completeness,
      capturedFileCount: capture.manifest.files.length, remainingCount: capture.manifest.remainingCount,
    },
  };
}

export const createStore: StoreFactory = (storage) => {
  const db = storage.database();
  storage.migrate(db, migrations);
  let disposed = false;
  const ensureOpen = () => { if (disposed) throw new Rejection("storage_error", "Review storage is disposed."); };
  const readRun = (threadId: string, runId: string): Run | null => {
    ensureOpen();
    const raw = db.prepare("SELECT * FROM hand_review_runs WHERE thread_id = ? AND run_id = ?").get(threadId, runId);
    if (!raw) return null;
    const row = rowSchema.parse(raw);
    const run = decode(runSchema, row.payload);
    if (run.runId !== row.run_id || run.threadId !== row.thread_id || run.generation !== row.generation ||
      run.state !== row.state || run.finishedAt !== row.finished_at ||
      (run.comparison !== null && (run.captureId !== run.comparison.capture.captureId || run.environmentId !== run.comparison.environmentId || run.hostId !== run.comparison.hostId)) ||
      (run.consent !== null && (run.preflight === null || run.preflight.invalidatedAt !== null ||
        run.consent.preflightId !== run.preflight.preflightId || !same(run.consent.binding, run.preflight.binding)))) {
      throw new Rejection("storage_error", "Stored run identities are inconsistent.");
    }
    return run;
  };
  const writeRun = (input: Run) => {
    const run = runSchema.parse(input);
    const result = db.prepare(`UPDATE hand_review_runs SET state = ?, finished_at = ?, payload = ? WHERE run_id = ? AND thread_id = ? AND generation = ?`)
      .run(run.state, run.finishedAt, JSON.stringify(run), run.runId, run.threadId, run.generation);
    if (result.changes !== 1) throw new Rejection("storage_error", "Review ownership changed before its metadata could be saved.");
  };
  const owned = (input: OwnedRunRequest, terminal = false): Run => {
    ensureOpen();
    ownedSchema.parse(input);
    const run = readRun(input.threadId, input.runId);
    if (!run) throw new Rejection("not_found", "Review run was not found.");
    const current = db.prepare("SELECT generation, current_run_id FROM hand_review_threads WHERE thread_id = ?").get(input.threadId) as { generation: number; current_run_id: string } | undefined;
    if (run.generation !== input.expectedGeneration || current?.generation !== input.expectedGeneration || current.current_run_id !== input.runId) {
      throw new Rejection("stale_generation", "This review generation no longer owns the run.");
    }
    if (!terminal && TERMINAL_RUN_STATES.includes(run.state)) throw new Rejection("invalid_state", "The review run is already terminal.");
    return run;
  };
  const mutate = <T>(action: () => T): Outcome<T> => {
    try { ensureOpen(); return { schemaVersion: 1, status: "ok", value: db.transaction(action).immediate() }; }
    catch (error) { return { schemaVersion: 1, status: "error", error: errorResult(error) }; }
  };
  const invalidate = (run: Run, at: number): void => {
    if (run.preflight && run.preflight.invalidatedAt === null) run.preflight.invalidatedAt = at;
    run.consent = null;
  };
  const requireConsent = (run: Run): void => {
    if (!run.consent || !run.preflight || run.preflight.invalidatedAt !== null || !same(run.consent.binding, run.preflight.binding)) {
      throw new Rejection("consent_changed", "Current consent is required before this operation.");
    }
  };
  const prune = (now: number): number => {
    timestampSchema.parse(now);
    const cutoff = now - 30 * 24 * 60 * 60 * 1000;
    // Completed reports and deletion tombstones have no automatic expiration.
    const rows = db.prepare(`SELECT run_id FROM hand_review_runs WHERE state IN ('failed', 'canceled', 'interrupted') AND finished_at <= ?
      AND NOT EXISTS (SELECT 1 FROM hand_review_reports WHERE hand_review_reports.run_id = hand_review_runs.run_id)`).all(cutoff) as { run_id: string }[];
    for (const row of rows) {
      db.prepare("DELETE FROM hand_review_candidates WHERE run_id = ?").run(row.run_id);
      db.prepare("DELETE FROM hand_review_preflight_ids WHERE run_id = ?").run(row.run_id);
      db.prepare("DELETE FROM hand_review_runs WHERE run_id = ?").run(row.run_id);
    }
    return rows.length;
  };
  const readReport = (threadId: string, reportId: string): ReportLookup => {
    ensureOpen();
    idSchema.parse(threadId); idSchema.parse(reportId);
    const raw = db.prepare("SELECT * FROM hand_review_reports WHERE thread_id = ? AND report_id = ?").get(threadId, reportId);
    if (!raw) return { schemaVersion: 1, state: "unavailable", reportId, reason: "Review report was not found." };
    const row = reportRowSchema.parse(raw);
    if (row.payload === null && row.deleted_at !== null) return {
      schemaVersion: 1, state: "deleted", reportId, deletedAt: row.deleted_at, description: "Review report deleted.",
    };
    if (row.payload === null || row.deleted_at !== null) throw new Rejection("storage_error", "Stored report deletion metadata is inconsistent.");
    const report = decode(reportSchema, row.payload);
    const run = readRun(threadId, row.run_id);
    if (!run?.comparison || run.reportId !== reportId || report.reportId !== reportId || report.threadId !== threadId ||
      report.runId !== row.run_id || report.generation !== run.generation || !same(report.comparison, summary(run.comparison))) {
      throw new Rejection("storage_error", "Stored report is not bound to its retained capture.");
    }
    if (!same(report.execution, run.execution)) throw new Rejection("storage_error", "Stored report execution identity is inconsistent.");
    validatePublication(report, run.comparison);
    return reportLookupSchema.parse({ schemaVersion: 1, state: "available", report, comparison: run.comparison });
  };
  const store: ReviewStore = {
    createPrepared(input) {
      ensureOpen();
      timestampSchema.parse(input.at);
      return db.transaction(() => {
        prune(input.at);
        const current = db.prepare("SELECT generation, current_run_id FROM hand_review_threads WHERE thread_id = ?").get(idSchema.parse(input.threadId)) as { generation: number; current_run_id: string } | undefined;
        if (current) {
          const run = readRun(input.threadId, current.current_run_id);
          if (run && !TERMINAL_RUN_STATES.includes(run.state)) return { run, existing: true };
        }
        const run = runSchema.parse({
          schemaVersion: input.schemaVersion, runId: input.runId, threadId: input.threadId, generation: (current?.generation ?? 0) + 1,
          state: "prepared", projectId: input.projectId, environmentId: input.environmentId, hostId: input.hostId,
          repositories: input.repositories, selection: input.selection, preflight: null, consent: null, comparison: null, execution: null,
          configurationFingerprint: null, workerId: null, captureId: null, workerState: "not_spawned", reportId: null, failure: null,
          createdAt: input.at, updatedAt: input.at, finishedAt: null,
          ...(input.panel ? { panel: input.panel } : {}),
        });
        db.prepare("INSERT INTO hand_review_runs VALUES (?, ?, ?, ?, ?, ?)").run(run.runId, run.threadId, run.generation, run.state, null, JSON.stringify(run));
        db.prepare(`INSERT INTO hand_review_threads VALUES (?, ?, ?) ON CONFLICT(thread_id) DO UPDATE SET generation = excluded.generation, current_run_id = excluded.current_run_id`)
          .run(run.threadId, run.generation, run.runId);
        return { run, existing: false };
      }).immediate();
    },
    getRun(threadId, runId) { idSchema.parse(threadId); idSchema.parse(runId); return readRun(threadId, runId); },
    getCurrentRun(threadId) {
      ensureOpen();
      const row = db.prepare("SELECT current_run_id FROM hand_review_threads WHERE thread_id = ?").get(idSchema.parse(threadId)) as { current_run_id: string } | undefined;
      return row ? readRun(threadId, idSchema.parse(row.current_run_id)) : null;
    },
    savePreflight(input, value) {
      return mutate(() => {
        const run = owned(input);
        const preflight = preflightRecordSchema.parse(value);
        if (!["prepared", "awaiting_consent"].includes(run.state) || preflight.invalidatedAt !== null) throw new Rejection("invalid_state", "Preflight requires active preparation.");
        const binding = preflight.binding;
        const repository = run.repositories.find((entry) => entry.repositoryId === binding.repositoryId);
        if (binding.threadId !== run.threadId || binding.runId !== run.runId || binding.generation !== run.generation ||
          binding.environmentId !== run.environmentId || binding.hostId !== run.hostId || !repository ||
          repository.repositoryRoot !== binding.comparison.repositoryRoot ||
          !repository.branches.some((branch) => branch.ref === binding.comparison.selectedRef)) throw new Rejection("invalid_selection", "Preflight does not match the prepared repository and run.");
        if (run.preflight?.preflightId === preflight.preflightId) {
          if (run.preflight.invalidatedAt !== null || !same(run.preflight, preflight)) {
            throw new Rejection("stale_preflight", "An invalidated preflight identifier cannot be reused or rebound.");
          }
          return run;
        }
        if (db.prepare("SELECT 1 FROM hand_review_preflight_ids WHERE preflight_id = ?").get(preflight.preflightId)) {
          throw new Rejection("stale_preflight", "This preflight identifier has already been used.");
        }
        db.prepare("INSERT INTO hand_review_preflight_ids VALUES (?, ?)").run(preflight.preflightId, run.runId);
        run.preflight = preflight; run.consent = null; run.execution = binding.execution;
        run.selection = { repositoryId: binding.repositoryId, selectedRef: binding.comparison.selectedRef };
        run.state = "awaiting_consent"; run.updatedAt = preflight.createdAt;
        writeRun(run); return run;
      });
    },
    invalidatePreflight(input, at) {
      return mutate(() => {
        timestampSchema.parse(at);
        const run = owned(input);
        if (run.workerId) throw new Rejection("invalid_state", "Cancel the owned analysis before renewing consent.");
        invalidate(run, at); run.comparison = null; run.captureId = null; run.configurationFingerprint = null;
        run.state = "awaiting_consent"; run.updatedAt = at;
        db.prepare("DELETE FROM hand_review_candidates WHERE run_id = ?").run(run.runId);
        writeRun(run); return run;
      });
    },
    saveConsent(input, value) {
      return mutate(() => {
        const run = owned(input);
        const consent = consentRecordSchema.parse(value);
        if (run.state !== "awaiting_consent" || !run.preflight || run.preflight.invalidatedAt !== null ||
          run.preflight.preflightId !== consent.preflightId || !same(run.preflight.binding, consent.binding) || consent.consentedAt < run.preflight.createdAt) {
          throw new Rejection("stale_preflight", "Consent must match the current authoritative preflight.");
        }
        run.consent = consent; run.updatedAt = consent.consentedAt; writeRun(run); return run;
      });
    },
    bindCapture(input, value, fingerprint, at) {
      return mutate(() => {
        const run = owned(input); requireConsent(run);
        const comparison = comparisonIdentitySchema.parse(value);
        validateCaptureMetadata(comparison);
        digestSchema.parse(fingerprint); timestampSchema.parse(at);
        const binding = run.consent!.binding;
        if (run.state !== "collecting" || comparison.environmentId !== run.environmentId || comparison.hostId !== run.hostId ||
          comparison.repositoryId !== binding.repositoryId || !same(comparison.capture.comparison, binding.comparison)) {
          throw new Rejection("consent_changed", "Captured identity must match current consent during collection.");
        }
        if (run.comparison && (!same(run.comparison, comparison) || run.configurationFingerprint !== fingerprint)) throw new Rejection("capture_inconsistent", "A bound capture cannot be replaced.");
        run.comparison = comparison; run.captureId = comparison.capture.captureId; run.configurationFingerprint = fingerprint;
        run.updatedAt = at; writeRun(run); return run;
      });
    },
    bindWorker(input, workerId, at) {
      return mutate(() => {
        ownedSchema.parse(input); idSchema.parse(workerId); timestampSchema.parse(at);
        let run = readRun(input.threadId, input.runId);
        if (!run) throw new Rejection("not_found", "Review run was not found.");
        if (run.generation !== input.expectedGeneration) throw new Rejection("stale_generation", "Worker binding generation does not match.");
        if (run.state === "completed") {
          if (run.workerId === workerId) return run;
          throw new Rejection("invalid_state", "Completed reviews cannot acquire a worker.");
        }
        const terminal = TERMINAL_RUN_STATES.includes(run.state);
        if (!terminal) {
          run = owned(input); requireConsent(run);
          if (run.state !== "dispatching") throw new Rejection("invalid_state", "Active worker binding requires the dispatching run.");
        }
        if (!run.comparison || !run.captureId || !run.configurationFingerprint || !run.execution ||
          (run.workerId !== null && run.workerId !== workerId)) {
          throw new Rejection("invalid_state", "Worker binding requires this run's captured dispatch identity.");
        }
        if (db.prepare("SELECT run_id FROM hand_review_runs WHERE run_id <> ? AND json_extract(payload, '$.workerId') = ?").get(run.runId, workerId)) {
          throw new Rejection("forbidden", "This worker already belongs to another review.");
        }
        if (run.workerId === workerId && (!terminal || run.workerState !== "active")) return run;
        run.workerId = workerId; run.workerState = terminal ? "stopping" : "active";
        run.updatedAt = at; writeRun(run); return run;
      });
    },
    setWorkerState(input, state, at) {
      return mutate(() => {
        const run = readRun(input.threadId, input.runId);
        ownedSchema.parse(input); timestampSchema.parse(at); workerStateSchema.parse(state);
        if (!run) throw new Rejection("not_found", "Review run was not found.");
        if (run.generation !== input.expectedGeneration) throw new Rejection("stale_generation", "Worker cleanup generation does not match.");
        if (!run.workerId || state === "not_spawned" || (TERMINAL_RUN_STATES.includes(run.state) && state === "active")) throw new Rejection("invalid_state", "Worker state does not match its owned run.");
        if (["stopped", "archived"].includes(run.workerState) && !["stopped", "archived"].includes(state)) throw new Rejection("invalid_state", "A finished worker cannot become active again.");
        run.workerState = state; run.updatedAt = at; writeRun(run); return run;
      });
    },
    transition(value) {
      const result = mutate(() => {
        const input = transitionRequestSchema.parse(value);
        const run = owned({ threadId: input.threadId, runId: input.runId, expectedGeneration: input.expectedGeneration });
        if (!input.expectedStates.includes(run.state) || input.nextState === "completed") throw new Rejection("invalid_state", "Run transition precondition failed.");
        const terminal = TERMINAL_RUN_STATES.includes(input.nextState);
        const next: Partial<Record<Run["state"], readonly Run["state"][]>> = {
          prepared: ["awaiting_consent"], awaiting_consent: ["collecting"], collecting: ["dispatching", "validating"],
          dispatching: ["running"], running: ["validating"], validating: ["running"],
        };
        if (!terminal && !next[run.state]?.includes(input.nextState)) throw new Rejection("invalid_state", "This run state transition is not permitted.");
        if (!terminal && input.failure !== null) throw new Rejection("invalid_state", "Active runs cannot carry a terminal failure.");
        if (["collecting", "dispatching", "running", "validating"].includes(input.nextState)) requireConsent(run);
        if (["dispatching", "validating"].includes(input.nextState) && !run.comparison) throw new Rejection("not_ready", "Capture binding is required.");
        if (input.nextState === "running" && !run.workerId) throw new Rejection("not_ready", "Worker binding is required.");
        if (run.state === "collecting" && input.nextState === "validating" &&
          (run.comparison!.capture.manifest.completeness !== "complete" || run.comparison!.capture.manifest.files.length !== 0)) {
          throw new Rejection("invalid_state", "Only a complete empty comparison bypasses agent dispatch.");
        }
        run.state = input.nextState; run.updatedAt = input.at; run.failure = input.failure;
        if (terminal) {
          run.finishedAt = input.at; invalidate(run, input.at);
          db.prepare("DELETE FROM hand_review_candidates WHERE run_id = ?").run(run.runId);
        }
        writeRun(run); return run;
      });
      return result.status === "ok" ? { schemaVersion: 1, state: "applied", run: result.value } : { schemaVersion: 1, state: "rejected", error: result.error };
    },
    saveCandidate(input, workerId, captureId, value) {
      return mutate(() => {
        const run = owned(input); requireConsent(run);
        const parsed = reportProposalSchema.safeParse(value);
        if (!parsed.success) throw new Rejection("invalid_report", "Candidate does not satisfy the bounded report schema.");
        const proposal = parsed.data;
        if (!["running", "validating"].includes(run.state) || run.workerId !== workerId || run.captureId !== captureId || !run.comparison) {
          throw new Rejection("forbidden", "Candidate must come from this active run's bound worker and capture.");
        }
        db.prepare("INSERT INTO hand_review_candidates VALUES (?, ?) ON CONFLICT(run_id) DO UPDATE SET proposal = excluded.proposal")
          .run(run.runId, JSON.stringify(proposal));
        return proposal;
      });
    },
    getCandidate(threadId, runId) {
      if (!store.getRun(threadId, runId)) return null;
      const row = db.prepare("SELECT proposal FROM hand_review_candidates WHERE run_id = ?").get(runId) as { proposal: string } | undefined;
      return row ? decode(reportProposalSchema, row.proposal) : null;
    },
    publish(value) {
      const result = mutate(() => {
        const parsed = publicationRequestSchema.safeParse(value);
        if (!parsed.success) throw new Rejection("invalid_report", "Publication does not satisfy the bounded report contract.");
        const input = parsed.data;
        const prior = owned({ threadId: input.threadId, runId: input.runId, expectedGeneration: input.expectedGeneration }, true);
        if (prior?.state === "completed" && prior.reportId !== null && prior.generation === input.expectedGeneration &&
          prior.workerId === input.expectedWorkerId && prior.captureId === input.expectedCaptureId) {
          const lookup = readReport(input.threadId, prior.reportId);
          if (lookup.state === "available" && same(lookup.report, input.report)) return { schemaVersion: 1 as const, state: "already_published" as const, reportId: prior.reportId };
          throw new Rejection("invalid_state", "An immutable publication cannot be replaced or restored after deletion.");
        }
        const run = owned({ threadId: input.threadId, runId: input.runId, expectedGeneration: input.expectedGeneration });
        requireConsent(run);
        const report = input.report;
        if (run.state !== "validating" || run.workerId !== input.expectedWorkerId || run.captureId !== input.expectedCaptureId ||
          !run.comparison || !run.configurationFingerprint || !same(report.comparison, summary(run.comparison)) ||
          !same(report.execution, run.execution) || !run.consent || !same(report.execution, run.consent.binding.execution)) {
          throw new Rejection("invalid_state", "Publication does not match the validating run's worker, capture, or execution identity.");
        }
        if (report.publishedAt < run.updatedAt || report.publishedAt < run.comparison.capture.capturedAt) {
          throw new Rejection("invalid_report", "Publication time cannot precede capture or run validation.");
        }
        const empty = run.comparison.capture.manifest.completeness === "complete" && run.comparison.capture.manifest.files.length === 0;
        const candidate = store.getCandidate(run.threadId, run.runId);
        if (empty !== report.empty || (!empty && (!run.workerId || !candidate)) || (empty && (report.groups.length || report.unclassified.files.length || report.evidence.length))) {
          throw new Rejection("invalid_report", "Publication requires a structured candidate or a deterministic empty comparison.");
        }
        const requestedEvidence = new Map(candidate?.evidenceRequests.map((request) => [request.evidenceId, request]) ?? []);
        const publishedEvidence = new Map(report.evidence.map((entry) => [entry.evidenceId, entry]));
        if (candidate && (!same(candidate.groups, report.groups) || !same(candidate.unclassified, report.unclassified) ||
          !same(candidate.analyzedPathIds, report.coverage.analyzedPathIds) || !same(candidate.investigation, report.coverage.investigation) ||
          requestedEvidence.size !== candidate.evidenceRequests.length || candidate.evidenceRequests.some((request) => {
            const entry = publishedEvidence.get(request.evidenceId);
            return !entry || !same(request, { schemaVersion: entry.schemaVersion, evidenceId: entry.evidenceId, path: entry.path, side: entry.side,
              digest: entry.digest, range: entry.range, role: entry.role, relationship: entry.relationship });
          }))) {
          throw new Rejection("invalid_report", "Published content must match the accepted candidate exactly.");
        }
        if (candidate) {
          for (const group of report.groups) for (const section of [...group.questions, ...group.influence]) for (const reference of section.references) {
            const request = requestedEvidence.get(reference.evidenceId);
            if (!request || !same(request, reference)) {
              throw new Rejection("invalid_evidence", "Publication citations must match declared candidate evidence requests.");
            }
          }
        }
        if (candidate && report.evidence.length > requestedEvidence.size) {
          const files = new Map(run.comparison.capture.manifest.files.map((file) => [file.pathId, file]));
          for (const entry of report.evidence) {
            if (requestedEvidence.has(entry.evidenceId)) continue;
            const file = entry.relationship.kind === "changed" ? files.get(entry.relationship.pathId) : undefined;
            const side = file?.revision[entry.side];
            const path = entry.side === "base" ? file?.revision.oldPath : file?.revision.newPath;
            if (entry.validation !== "validated" || entry.captureId !== run.captureId || !file || file.textItemIds.length === 0 ||
              entry.path !== path || !side || side.content.state !== "present" || side.content.digest !== entry.digest ||
              side.mode !== entry.mode || side.content.byteLength !== entry.byteLength) {
              throw new Rejection("invalid_evidence", "Unrequested evidence must identify validated initial source admitted by this capture.");
            }
          }
        }
        validatePublication(report, run.comparison);
        db.prepare("INSERT INTO hand_review_reports VALUES (?, ?, ?, ?, NULL)").run(report.reportId, run.threadId, run.runId, JSON.stringify(report));
        run.state = "completed"; run.reportId = report.reportId; run.updatedAt = report.publishedAt; run.finishedAt = report.publishedAt;
        run.failure = null; invalidate(run, report.publishedAt); writeRun(run);
        db.prepare("DELETE FROM hand_review_candidates WHERE run_id = ?").run(run.runId);
        return { schemaVersion: 1 as const, state: "published" as const, reportId: report.reportId };
      });
      return result.status === "ok" ? result.value : { schemaVersion: 1, state: "rejected", error: result.error };
    },
    getReport: readReport,
    getEvidence(threadId, reportId, evidenceId) {
      idSchema.parse(evidenceId);
      const lookup = readReport(threadId, reportId);
      return lookup.state === "available" ? lookup.report.evidence.find((entry) => entry.evidenceId === evidenceId) ?? null : null;
    },
    deleteReport(threadId, reportId, at) {
      return mutate(() => {
        timestampSchema.parse(at);
        const lookup = readReport(threadId, reportId);
        if (lookup.state === "unavailable") throw new Rejection("not_found", "Review report was not found.");
        if (lookup.state === "deleted") return { schemaVersion: 1 as const, reportId, deletedAt: lookup.deletedAt };
        db.prepare("UPDATE hand_review_reports SET payload = NULL, deleted_at = ? WHERE thread_id = ? AND report_id = ?").run(at, threadId, reportId);
        const run = readRun(threadId, lookup.report.runId)!;
        run.comparison = null; run.captureId = null; run.preflight = null; run.consent = null;
        run.repositories = []; run.selection = null; run.configurationFingerprint = null; run.execution = null;
        run.updatedAt = at; writeRun(run);
        db.prepare("DELETE FROM hand_review_candidates WHERE run_id = ?").run(run.runId);
        return { schemaVersion: 1 as const, reportId, deletedAt: at };
      });
    },
    deleteThread(threadId) {
      ensureOpen(); idSchema.parse(threadId);
      db.transaction(() => {
        db.prepare("DELETE FROM hand_review_candidates WHERE run_id IN (SELECT run_id FROM hand_review_runs WHERE thread_id = ?)").run(threadId);
        db.prepare("DELETE FROM hand_review_preflight_ids WHERE run_id IN (SELECT run_id FROM hand_review_runs WHERE thread_id = ?)").run(threadId);
        db.prepare("DELETE FROM hand_review_reports WHERE thread_id = ?").run(threadId);
        db.prepare("DELETE FROM hand_review_runs WHERE thread_id = ?").run(threadId);
        db.prepare("DELETE FROM hand_review_threads WHERE thread_id = ?").run(threadId);
      }).immediate();
    },
    listNonterminalRuns() {
      ensureOpen();
      const rows = db.prepare("SELECT thread_id, run_id FROM hand_review_runs WHERE finished_at IS NULL ORDER BY rowid").all() as { thread_id: string; run_id: string }[];
      return rows.map((row) => readRun(row.thread_id, row.run_id)!);
    },
    listOwnedWorkers() {
      ensureOpen();
      const rows = db.prepare("SELECT thread_id, run_id FROM hand_review_runs WHERE json_extract(payload, '$.workerId') IS NOT NULL ORDER BY rowid").all() as { thread_id: string; run_id: string }[];
      return rows.map((row) => readRun(row.thread_id, row.run_id)!).filter((run) => !["stopped", "archived"].includes(run.workerState))
        .map((run) => ({ runId: run.runId, threadId: run.threadId, workerId: run.workerId!, state: run.workerState }));
    },
    pruneFailedRuns(now) { ensureOpen(); return db.transaction(() => prune(now)).immediate(); },
    dispose() { disposed = true; },
  };
  store.pruneFailedRuns(Date.now());
  return store;
};

function validateCaptureMetadata(comparison: ComparisonIdentity): void {
  const capture = comparison.capture;
  const paths = new Set<string>();
  const itemIds = new Set<string>();
  let textFiles = 0;
  for (const file of capture.manifest.files) {
    if (paths.has(file.path) || createHash("sha256").update(JSON.stringify(file.revision)).digest("hex") !== file.revisionFingerprint) {
      throw new Rejection("capture_inconsistent", "Captured paths and revision fingerprints must identify immutable revisions.");
    }
    paths.add(file.path);
    if (file.textItemIds.length > 0) textFiles++;
    for (const itemId of file.textItemIds) {
      if (itemIds.has(itemId)) throw new Rejection("capture_inconsistent", "Captured text identifiers cannot belong to multiple items.");
      itemIds.add(itemId);
    }
  }
  if (capture.manifest.files.length > capture.limits.manifestEntries ||
    serializedBytes(capture.manifest) > capture.limits.manifestBytes || textFiles > capture.limits.initialFiles) {
    throw new Rejection("limit_exceeded", "Captured metadata exceeds its declared collection limits.");
  }
}

function validatePublication(report: ReviewReport, comparison: ComparisonIdentity): void {
  validateCaptureMetadata(comparison);
  const files = new Map(comparison.capture.manifest.files.map((file) => [file.pathId, file]));
  const primary = new Set<string>();
  const ids = new Set<string>();
  const changedPaths = new Set<string>();
  const classify = (pathId: string): void => {
    if (!files.has(pathId) || primary.has(pathId)) throw new Rejection("invalid_report", "Publication has unknown or duplicate primary membership.");
    primary.add(pathId);
  };
  const identify = (id: string): void => {
    if (ids.has(id)) throw new Rejection("invalid_report", "Publication group, question, and Influence identifiers must be unique.");
    ids.add(id);
  };
  for (const group of report.groups) {
    identify(group.id);
    for (const member of group.files) classify(member.pathId);
    for (const section of [...group.questions, ...group.influence]) identify(section.id);
    if (new Set(group.crossReferences).size !== group.crossReferences.length || group.crossReferences.some((id) => !files.has(id))) {
      throw new Rejection("invalid_report", "Publication cross-references must identify unique captured paths.");
    }
  }
  for (const member of report.unclassified.files) classify(member.pathId);
  if (primary.size !== files.size) throw new Rejection("invalid_report", "Publication must classify every captured file exactly once.");
  let suppliedFiles = 0;
  let suppliedItems = 0;
  const reasons = new Map<string, number>();
  let omittedFiles = 0;
  for (const file of files.values()) {
    if (file.textItemIds.length > 0) suppliedFiles++;
    suppliedItems += file.textItemIds.length;
    for (const path of [file.revision.oldPath, file.revision.newPath]) if (path !== null) changedPaths.add(path);
    const omitted = new Set(file.omissionReasons);
    for (const side of [file.revision.base, file.revision.final]) {
      if (side.content.state === "omitted") omitted.add(side.content.reason);
      if (side.content.state === "unavailable") omitted.add("unavailable");
    }
    if (omitted.size) omittedFiles++;
    for (const reason of omitted) reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
  }
  const coverage = report.coverage;
  if (coverage.collectedMetadataFiles !== files.size || coverage.collectionCompleteness !== comparison.capture.manifest.completeness ||
    coverage.remainingCount !== comparison.capture.manifest.remainingCount || coverage.suppliedTextFiles !== suppliedFiles ||
    coverage.metadataOnlyFiles !== files.size - suppliedFiles || new Set(coverage.analyzedPathIds).size !== coverage.analyzedPathIds.length ||
    coverage.analyzedPathIds.some((id) => {
      const file = files.get(id);
      return !file || file.binary || !file.textItemIds.length || file.omissionReasons.length > 0 ||
        [file.revision.base, file.revision.final].some((side) =>
          side.mode === "160000" || side.content.state === "omitted" || side.content.state === "unavailable");
    })) {
    throw new Rejection("invalid_report", "Publication coverage must match the retained capture.");
  }
  if (coverage.omittedFiles !== omittedFiles || !same(coverage.omissions,
    [...reasons].sort(([a], [b]) => a.localeCompare(b)).map(([reason, count]) => ({ reason, files: count }))) ||
    coverage.suppliedTextBytes > Math.min(comparison.capture.limits.initialTextBytes, suppliedItems * comparison.capture.limits.textItemBytes)) {
    throw new Rejection("invalid_report", "Publication omissions and text budgets must match the capture.");
  }
  const investigation = coverage.investigation;
  if (investigation.completeness === "complete" && (investigation.limitsReached.length > 0 || investigation.unfinishedWork.length > 0 ||
    investigation.additionalFilesRead === null || investigation.additionalTextBytes === null || investigation.elapsedMilliseconds === null)) {
    throw new Rejection("invalid_report", "Complete investigation requires known measurements and no unfinished work or reached limits.");
  }
  if (investigation.completeness === "not_performed" && ((investigation.additionalFilesRead ?? 0) > 0 ||
    (investigation.additionalTextBytes ?? 0) > 0 || report.groups.some((group) => group.influence.length > 0) ||
    report.evidence.some((entry) => entry.relationship.kind === "unchanged"))) {
    throw new Rejection("invalid_report", "Investigation evidence cannot be labeled not performed.");
  }
  const evidence = new Map(report.evidence.map((entry) => [entry.evidenceId, entry]));
  if (evidence.size !== report.evidence.length || report.evidence.some((entry) => entry.captureId !== comparison.capture.captureId)) {
    throw new Rejection("invalid_evidence", "Published evidence must belong to this capture.");
  }
  for (const entry of evidence.values()) {
    if (entry.mode === "160000" && entry.validation === "validated") throw new Rejection("invalid_evidence", "Submodule metadata cannot support source line references.");
    if (entry.relationship.kind === "unchanged") {
      if (entry.relationship.captureId !== comparison.capture.captureId || changedPaths.has(entry.path)) {
        throw new Rejection("invalid_evidence", "Unchanged evidence does not belong to unchanged material in this capture.");
      }
    } else {
      const file = files.get(entry.relationship.pathId);
      const side = file?.revision[entry.side];
      if (!file || file.binary || !side || side.mode !== entry.mode || side.mode === "160000" ||
        (entry.side === "base" ? file.revision.oldPath : file.revision.newPath) !== entry.path ||
        side.content.state === "absent" || side.content.state === "unavailable" || side.content.digest !== entry.digest ||
        (entry.validation === "validated" && side.content.byteLength !== entry.byteLength)) {
        throw new Rejection("invalid_evidence", "Changed evidence does not match its captured revision.");
      }
    }
  }
  for (const group of report.groups) for (const section of [...group.questions, ...group.influence]) for (const ref of section.references) {
    const entry = evidence.get(ref.evidenceId);
    if (!entry || entry.validation !== "validated" || !same(ref, { schemaVersion: entry.schemaVersion, evidenceId: entry.evidenceId,
      path: entry.path, side: entry.side, digest: entry.digest, range: entry.range, role: entry.role, relationship: entry.relationship })) {
      throw new Rejection("invalid_evidence", "Publication citations require exact validated evidence metadata.");
    }
  }
}
