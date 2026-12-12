import { useMemo, useState, type ReactNode } from "react";
import { useComposer } from "@get-bb/plugin-sdk/app";
import type { ComparisonIdentity, ReviewReport, SourceReference } from "../contract";
import { errorMessage, followupText } from "../lib/utils";
import { Button } from "./ui/button";

export interface ReportProps {
  report: ReviewReport;
  comparison: ComparisonIdentity;
  panel?: boolean;
}

export function Report({ report, comparison, panel = false }: ReportProps) {
  const composer = useComposer();
  const [message, setMessage] = useState<string | null>(null);
  const files = useMemo(() => new Map(comparison.capture.manifest.files.map((file) => [file.pathId, file])), [comparison]);
  const groups = useMemo(() => {
    const priority = { high: 0, medium: 1, low: 2 };
    return [...report.groups].sort((left, right) => priority[left.attention] - priority[right.attention]);
  }, [report.groups]);
  const canAsk = !panel && composer.scope.kind === "thread" && composer.scope.threadId === report.threadId;
  const ask = (groupId: string) => {
    if (!canAsk) return;
    try {
      composer.insert(followupText(report, groupId), { at: "end", block: true });
      composer.focus();
      setMessage("Follow-up added to the composer. Review the draft and send it when you're ready.");
    } catch (cause) { setMessage(errorMessage(cause)); }
  };
  const references = (items: readonly SourceReference[]) => items.length > 0 && <ul className="hr-references">{items.map((reference) => {
    const evidence = report.evidence.find((item) => item.evidenceId === reference.evidenceId && item.path === reference.path &&
      item.side === reference.side && item.digest === reference.digest && item.range.start === reference.range.start && item.range.end === reference.range.end);
    return <li key={reference.evidenceId}><span>{reference.path}:{reference.range.start}–{reference.range.end} ({reference.side}, {reference.role.replaceAll("_", " ")})</span>
      {!evidence && <span> Reference unavailable in this report</span>}</li>;
  })}</ul>;
  const fileList = (members: readonly { pathId: string }[]) => <ul className="hr-files">{members.map(({ pathId }) => {
    const file = files.get(pathId);
    if (!file) return <li key={pathId} role="alert">Captured file metadata is unavailable for {pathId}. Reopen or rerun this review.</li>;
    const separator = file.path.lastIndexOf("/");
    const basename = file.path.slice(separator + 1);
    const directory = separator >= 0 ? file.path.slice(0, separator) : null;
    return <li key={pathId}>
      <span className="hr-file-name">{basename}</span>{directory && <span className="hr-file-directory">{directory}</span>}
    </li>;
  })}</ul>;
  return <article data-bb-plugin="hand-review" className="hr-report hr-stack" aria-label="Manual review report">
    <header className="hr-stack">
      {panel ? <h3>Review summary</h3> : <h2>Start Review</h2>}
      {report.empty && <p className="hr-muted">Nothing requires review in this comparison</p>}
    </header>
      {groups.map((group) => {
        return <section key={group.id} className="hr-group hr-stack" aria-label={group.title}>
          <header><h3>{group.title}</h3><p className="hr-attention"><strong>{group.attention[0]!.toUpperCase() + group.attention.slice(1)} attention</strong> — {group.attentionReason}</p></header>
          <p className="hr-preserve">{group.explanation}</p>
          <div className="hr-key"><h4>Key to review</h4><p>{group.keyToReview}</p></div>
          {!panel && <Button size="sm" variant="outline" disabled={!canAsk} onClick={() => ask(group.id)}>Ask about this group</Button>}
          {group.questions.length > 0 && <section aria-label={`Questions for ${group.title}`} className="hr-stack"><h4>Review questions</h4>{group.questions.map((question) => <div key={question.id} className="hr-question hr-stack">
            <p><strong>{question.question}</strong></p><h5>Observed behavior</h5><ul>{question.observations.map((observation) => <li key={observation}>{observation}</li>)}</ul>
            <p><strong>Uncertainty:</strong> {question.uncertainty}</p>{references(question.references)}
          </div>)}</section>}
          {group.influence.length > 0 && <section aria-label={`Influence for ${group.title}`} className="hr-stack"><h4>Influence</h4>
            {group.influence.map((influence) => <div key={influence.id} className="hr-influence hr-stack">
              <p><strong>Observed dependency:</strong> {influence.observedDependency}</p><p><strong>Possible consequence:</strong> {influence.possibleConsequence}</p>
              <p><strong>Recommendation:</strong> {influence.recommendation}</p><p><strong>Uncertainty:</strong> {influence.uncertainty}</p>{references(influence.references)}
            </div>)}
          </section>}
          <FileDisclosure label={`Changed files (${group.files.length})`}>{() => fileList(group.files)}</FileDisclosure>
        </section>;
      })}
      {report.unclassified.files.length > 0 && <section aria-label="Unclassified changes" className="hr-group hr-stack"><h3>Unclassified changes</h3><p>{report.unclassified.reason}</p><FileDisclosure label={`Unclassified files (${report.unclassified.files.length})`}>{() => fileList(report.unclassified.files)}</FileDisclosure></section>}
    {!panel && groups.length > 0 && !canAsk && <p className="hr-muted">Open this report in its invoking chat to prepare follow-up questions.</p>}
    {!panel && groups.length > 0 && <p className="hr-muted">Ask actions only fill the composer. You decide whether to send.</p>}
    {message && <p role="status">{message}</p>}
  </article>;
}

function FileDisclosure({ label, children }: { label: string; children(): ReactNode }) {
  const [open, setOpen] = useState(false);
  return <details className="hr-file-disclosure" onToggle={(event) => {
    if (event.target === event.currentTarget) setOpen(event.currentTarget.open);
  }}>
    <summary>{label}</summary>{open && children()}
  </details>;
}
