import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useRealtime, useRealtimeConnectionState, useRpc } from "@get-bb/plugin-sdk/app";
import { invalidationSchema, rpcContract, TERMINAL_RUN_STATES, type ReportLookup, type RunView } from "../contract";
import { Report } from "./Report";
import { Button } from "./ui/button";
import { errorMessage, runLabels, unwrap } from "../lib/utils";
export function RunReport({ threadId, runId, description, panel = false, onRerun, onRunChange }: {
  threadId: string; runId: string; description: string; panel?: boolean;
  onRerun?(runId: string): void; onRunChange?(run: RunView): void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const connection = useRealtimeConnectionState();
  const previousConnection = useRef(connection);
  const alive = useRef(true);
  const sequence = useRef(0);
  const [run, setRun] = useState<RunView | null>(null);
  const [lookup, setLookup] = useState<ReportLookup | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const actionPending = useRef(false);
  const refreshPending = useRef(false);
  const refreshAgain = useRef(false);
  const [confirmation, setConfirmation] = useState<"rerun" | "cancel" | null>(null);
  const [rerunId, setRerunId] = useState<string | null>(null);
  const confirmationOrigin = useRef<HTMLElement | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { if (run) onRunChange?.(run); }, [run, onRunChange]);
  const refresh = useCallback(async () => {
    if (refreshPending.current) { refreshAgain.current = true; return; }
    refreshPending.current = true;
    do {
      refreshAgain.current = false;
      const request = ++sequence.current;
      try {
        const value = unwrap(rpcContract.getRun.output.parse(await rpc.call("getRun", { schemaVersion: 1, threadId, runId })));
        if (value.threadId !== threadId || value.runId !== runId) throw new Error(`BB returned a different review run. Reopen this ${panel ? "panel" : "chat"} and try again.`);
        let reportLookup: ReportLookup | null = null;
        if (value.reportId) {
          reportLookup = unwrap(rpcContract.getReport.output.parse(await rpc.call("getReport", { schemaVersion: 1, threadId, reportId: value.reportId })));
          if (reportLookup.state === "available") {
            const { report, comparison } = reportLookup;
            if (report.threadId !== threadId || report.runId !== runId || report.reportId !== value.reportId || report.generation !== value.generation ||
              report.comparison.capture.captureId !== comparison.capture.captureId ||
              report.comparison.capture.fingerprint !== comparison.capture.fingerprint ||
              report.comparison.environmentId !== comparison.environmentId || report.comparison.hostId !== comparison.hostId ||
              report.comparison.repositoryId !== comparison.repositoryId ||
              JSON.stringify(report.comparison.capture.comparison) !== JSON.stringify(comparison.capture.comparison) ||
              report.comparison.capture.capturedFileCount !== comparison.capture.manifest.files.length) {
              throw new Error(`BB returned mismatched captured report metadata. Reopen this ${panel ? "panel" : "chat"} or prepare a new review.`);
            }
          } else if (reportLookup.reportId !== value.reportId) throw new Error(`BB returned a different report lookup. Reopen this ${panel ? "panel" : "chat"} and try again.`);
        }
        if (alive.current && request === sequence.current) { setRun(value); setLookup(reportLookup); setError(null); }
      } catch (cause) { if (alive.current && request === sequence.current) setError(errorMessage(cause)); }
      finally { if (alive.current && request === sequence.current) setLoading(false); }
    } while (alive.current && refreshAgain.current);
    refreshPending.current = false;
  }, [rpc, threadId, runId, panel]);
  useEffect(() => {
    alive.current = true;
    void refresh();
    return () => { alive.current = false; sequence.current++; };
  }, [refresh]);
  useEffect(() => {
    if (connection === "connected" && previousConnection.current !== "connected") void refresh();
    previousConnection.current = connection;
  }, [connection, refresh]);
  useRealtime("runs", (payload) => {
    const parsed = invalidationSchema.safeParse(payload);
    if (parsed.success && parsed.data.threadId === threadId && parsed.data.runId === runId) void refresh();
  });
  useEffect(() => {
    if (run && TERMINAL_RUN_STATES.includes(run.state) && run.workerState !== "stopping") return;
    const timer = setInterval(() => { void refresh(); }, 1500);
    return () => clearInterval(timer);
  }, [refresh, run?.state, run?.workerState]);
  const requestConfirmation = (action: "rerun" | "cancel") => {
    confirmationOrigin.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setConfirmation(action);
  };
  const closeConfirmation = () => {
    setConfirmation(null);
    if (confirmationOrigin.current?.isConnected) confirmationOrigin.current.focus(); else heading.current?.focus();
  };
  const performAction = async () => {
    if (!confirmation || actionPending.current) return;
    actionPending.current = true;
    setBusy(true);
    setError(null);
    sequence.current++;
    try {
      if (confirmation === "cancel") {
        const value = unwrap(rpcContract.cancelReview.output.parse(await rpc.call("cancelReview", { schemaVersion: 1, threadId, runId })));
        if (value.threadId !== threadId || value.runId !== runId) throw new Error("BB returned a different canceled run. Refresh this review.");
        if (alive.current) setRun(value);
      } else if (confirmation === "rerun") {
        const prepared = unwrap(rpcContract.rerunReview.output.parse(await rpc.call("rerunReview", { schemaVersion: 1, threadId, priorRunId: runId })));
        if (alive.current) {
          if (panel && onRerun) onRerun(prepared.runId); else setRerunId(prepared.runId);
        }
      }
      if (alive.current) {
        if (confirmation !== "rerun") confirmationOrigin.current = heading.current;
        closeConfirmation();
        void refresh();
      }
    } catch (cause) { if (alive.current) setError(errorMessage(cause)); }
    finally { actionPending.current = false; if (alive.current) setBusy(false); }
  };
  const terminal = run && TERMINAL_RUN_STATES.includes(run.state);
  return <section data-bb-plugin="hand-review" className="hr-surface hr-stack" aria-label="Review request">
    {!(run?.state === "completed" && lookup?.state === "available") && <header className="hr-stack"><h2 ref={heading} tabIndex={-1}>{run ? runLabels[run.state] : "Review request"}</h2><p>{description}</p></header>}
    {loading && <p role="status">Loading review state…</p>}
    {connection !== "connected" && <p role="status">Reconnecting to BB. The displayed review may be out of date; reconnecting refreshes server state.</p>}
    {run?.workerState === "stopping" && <p role="status">Stopping — the run is terminal, but the machine hasn't confirmed worker shutdown. Late results can't complete this run.</p>}
    {run?.failure && <p role="alert" className="hr-error">{run.failure.message} ({run.failure.code}). Prepare a full rerun after resolving this condition.</p>}
    {run?.state === "awaiting_consent" && <p>{panel
      ? "The repository changed. Choose your comparison and start analysis again."
      : "Review the pending selection form and renew consent. No analysis starts while consent is pending."}</p>}
    {rerunId && <p role="status">Full rerun prepared. Complete the new selection and consent form. This request still shows its earlier capture.</p>}
    {run && !terminal && <Button variant="outline" disabled={busy} onClick={() => requestConfirmation("cancel")}>Cancel review</Button>}
    {run && terminal && lookup?.state !== "available" && <Button variant="outline" disabled={busy} onClick={() => requestConfirmation("rerun")}>Rerun full analysis</Button>}
    {error && <div role="alert" className="hr-error"><p>{error}</p><p>Any retained report below belongs to its earlier capture.</p><Button variant="outline" disabled={busy} onClick={() => void refresh()}>Retry review state</Button></div>}
    {lookup?.state === "available" && <Report report={lookup.report} comparison={lookup.comparison} panel={panel} />}
    {lookup?.state === "deleted" && <div role="status"><h3>Report deleted</h3><p>{lookup.description}</p><p>Deleted {new Date(lookup.deletedAt).toLocaleString()}. {panel ? "This panel retains the review settings." : "This transcript retains only the review request."}</p></div>}
    {lookup?.state === "unavailable" && <p role="alert">Report unavailable: {lookup.reason}. Reopen this {panel ? "panel" : "chat"} or prepare a full rerun.</p>}
    {confirmation && <Confirmation action={confirmation} busy={busy} panel={panel} onCancel={closeConfirmation} onConfirm={() => void performAction()} />}
  </section>;
}

function Confirmation({ action, busy, panel, onCancel, onConfirm }: { action: "rerun" | "cancel"; busy: boolean; panel: boolean; onCancel(): void; onConfirm(): void }) {
  const detailId = useId();
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => { cancel.current?.focus(); }, []);
  const label = action === "cancel" ? "Cancel this review?" : "Rerun full analysis?";
  return <div role="alertdialog" aria-modal="false" aria-label={label} aria-describedby={detailId} className="hr-confirm hr-stack" onKeyDown={(event) => {
    if (event.key === "Escape" && !busy) { event.preventDefault(); event.stopPropagation(); onCancel(); }
  }}>
    <h3>{label}</h3><p id={detailId}>{action === "cancel" ? "Stop only this review's worker. Canceling doesn't complete analysis or mark any file Viewed."
        : panel ? "Capture a fresh comparison with these saved settings. Older reports and native Viewed marks stay unchanged."
          : "Prepare a fresh comparison and consent form. The full rerun stops an earlier active review, preserves older reports, and never clears native Viewed marks."}</p>
    <div className="hr-actions"><Button ref={cancel} variant="outline" disabled={busy} onClick={onCancel}>Keep review</Button>
      <Button disabled={busy} onClick={onConfirm}>{busy ? "Working…" : action === "cancel" ? "Confirm cancellation" : "Confirm full rerun"}</Button></div>
  </div>;
}
