import { useEffect, useRef, useState } from "react";
import { useComposer, useRpc, type PluginPendingInteractionProps } from "@get-bb/plugin-sdk/app";
import { consentSubmissionSchema, rpcContract, selectionInteractionSchema, type SelectionInteraction } from "../contract";
import { errorMessage, unwrap } from "../lib/utils";
import { Button } from "./ui/button";

export function Selection(props: PluginPendingInteractionProps) {
  const parsed = selectionInteractionSchema.safeParse(props.interaction.payload);
  if (!parsed.success || parsed.data.threadId !== props.interaction.threadId) return <InvalidSelection {...props} />;
  return <SelectionForm key={`${props.interaction.id}:${JSON.stringify(parsed.data)}`} {...props} selection={parsed.data} />;
}

function InvalidSelection({ cancel }: PluginPendingInteractionProps) {
  const composer = useComposer();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return <section data-bb-plugin="hand-review" className="hr-surface hr-stack">
    <p role="alert">Review selection couldn't be loaded. Cancel and select Start review again.</p>
    {error && <p role="alert">{error}</p>}
    <Button variant="outline" disabled={busy} onClick={() => {
      setBusy(true);
      void cancel().then(() => setTimeout(() => composer.focus(), 0))
        .catch((cause) => { setError(errorMessage(cause)); setBusy(false); });
    }}>{busy ? "Canceling…" : "Cancel"}</Button>
  </section>;
}

function SelectionForm({ selection, submit, cancel }: PluginPendingInteractionProps & { selection: SelectionInteraction }) {
  const rpc = useRpc<typeof rpcContract>();
  const composer = useComposer();
  const firstRepository = selection.repositories.find((repo) => repo.repositoryId === selection.defaultSelection?.repositoryId) ?? selection.repositories[0];
  const defaultRef = firstRepository?.branches.find((branch) => branch.ref === selection.defaultSelection?.selectedRef)?.ref ?? "";
  const [choice, setChoice] = useState({ repositoryId: firstRepository?.repositoryId ?? "", selectedRef: defaultRef });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(selection.preparationError?.message ?? null);
  const actionPending = useRef(false);
  const firstControl = useRef<HTMLSelectElement>(null);
  const repository = selection.repositories.find((repo) => repo.repositoryId === choice.repositoryId);
  const validChoice = repository?.branches.some((branch) => branch.ref === choice.selectedRef) ?? false;

  useEffect(() => { firstControl.current?.focus(); }, []);

  const changeChoice = (next: typeof choice) => {
    if (actionPending.current) return;
    setError(null);
    setChoice(next);
  };
  const cancelSelection = async () => {
    if (actionPending.current) return;
    actionPending.current = true;
    setBusy(true);
    try {
      await cancel();
      setTimeout(() => composer.focus(), 0);
    } catch (cause) { setError(errorMessage(cause)); setBusy(false); actionPending.current = false; }
  };
  const start = async () => {
    if (busy || actionPending.current || !validChoice || !repository) return;
    actionPending.current = true;
    setBusy(true);
    setError(null);
    try {
      const response = await rpc.call("inspectSelection", { schemaVersion: 1, threadId: selection.threadId, runId: selection.runId, ...choice });
      const view = unwrap(rpcContract.inspectSelection.output.parse(response));
      if (view.comparison.selectedRef !== choice.selectedRef || view.comparison.repositoryRoot !== repository.repositoryRoot) {
        throw new Error("The target comparison changed.");
      }
      await submit(consentSubmissionSchema.parse({ schemaVersion: 1, runId: selection.runId, ...choice, preflightId: view.preflightId, consent: true }));
    } catch (cause) {
      setError(`${errorMessage(cause)} Select Start analysis to retry.`);
      setBusy(false);
      actionPending.current = false;
    }
  };
  return <form data-bb-plugin="hand-review" data-question-form className="hr-surface hr-stack" aria-label="Review selection" aria-busy={busy}
    onSubmit={(event) => { event.preventDefault(); void start(); }} onKeyDown={(event) => {
      if (event.key === "Escape" && !busy) { event.preventDefault(); event.stopPropagation(); void cancelSelection(); }
    }}>
    {!selection.repositories.length && <p role="alert">No repository is available. Open a thread with a repository checkout, then select Start review again.</p>}
    <div className="hr-fields">
      <label>Target branch<select ref={firstControl} value={choice.selectedRef} disabled={busy || !repository?.branches.length}
        onChange={(event) => changeChoice({ ...choice, selectedRef: event.target.value })}>
        <option value="">Choose a target branch</option>
        {(["local", "remote"] as const).map((kind) => <optgroup key={kind} label={kind === "local" ? "Local branches" : "Remote-tracking branches"}>
          {repository?.branches.filter((branch) => branch.kind === kind).map((branch) => <option key={branch.ref} value={branch.ref}>{branch.label}</option>)}
        </optgroup>)}
      </select></label>
    </div>
    {repository && !repository.branches.length && <p>No branch choices are available. Create a local branch or restore repository access, then reopen Start review.</p>}
    {repository?.branchesTruncated && <p className="hr-notice">Branch choices are incomplete. Reopen Start review after narrowing the repository's available refs.</p>}
    {busy && <p role="status">Starting analysis…</p>}
    {error && <p role="alert" className="hr-error">{error}</p>}
    <div className="hr-actions"><Button type="submit" disabled={busy || !validChoice}>{busy ? "Starting…" : "Start analysis"}</Button>
      <Button variant="outline" disabled={busy} onClick={() => void cancelSelection()}>Cancel</Button></div>
  </form>;
}
