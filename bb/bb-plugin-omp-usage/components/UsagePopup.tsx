import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { experimental_usePluginId, useComposer, useSdk } from "@get-bb/plugin-sdk/app";
import { rpcContract, type UsageLimitView, type UsageSnapshot } from "../contract";
import { Button } from "./ui/button";
import { Icon } from "./ui/icon";

const quantity = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 8 });
const percent = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 2 });
const amount = (value: number | undefined) => value === undefined ? "Unknown" : quantity.format(value);

function Timestamp({ value }: { value: number }) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return <span>Unknown</span>;
  return <time dateTime={date.toISOString()}>{date.toLocaleString()}</time>;
}

function Limit({ limit }: { limit: UsageLimitView }) {
  return <article className="bb-omp-usage-limit" aria-label={limit.label}>
    <div className="bb-omp-usage-heading"><h4>{limit.label}</h4>{limit.status && <span>{limit.status}</span>}</div>
    <dl className="bb-omp-usage-scope">
      {Object.entries(limit.scope).map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{String(value)}</dd></div>)}
    </dl>
    {Object.keys(limit.scope).length === 0 && <p className="text-muted-foreground">Scope not reported</p>}
    <dl className="bb-omp-usage-quantities">
      <div><dt>Used</dt><dd>{amount(limit.used)} <span>{limit.unit}</span></dd></div>
      <div><dt>Limit</dt><dd>{amount(limit.limit)} <span>{limit.unit}</span></dd></div>
      <div><dt>Remaining</dt><dd>{amount(limit.remaining)} <span>{limit.unit}</span></dd></div>
    </dl>
    {limit.usedFraction !== undefined && <p className="bb-omp-usage-numeric">Reported usage: {percent.format(limit.usedFraction)}{limit.usedFraction > 1 ? " · Over limit" : ""}</p>}
    {limit.used !== undefined && limit.limit !== undefined && limit.used > limit.limit && <p>Overage: {quantity.format(limit.used - limit.limit)} {limit.unit}</p>}
    {limit.windowLabel && <p>Window: {limit.windowLabel}</p>}
    {limit.windowId && <p>Window ID: {limit.windowId}</p>}
    {limit.windowDurationMs !== undefined && <p>Window duration: {quantity.format(limit.windowDurationMs)} ms</p>}
    {(limit.resetsAt !== undefined || limit.resetLabel) && <p>
      {limit.resetLabel ?? "Resets"}{limit.resetsAt !== undefined && <>: <Timestamp value={limit.resetsAt} /></>}
    </p>}
    {limit.notes.length > 0 && <ul className="bb-omp-usage-notes">{limit.notes.map((note, i) => <li key={i}>{note}</li>)}</ul>}
  </article>;
}

type QuotaWindow = "5h" | "7d";
const quotaWindows: QuotaWindow[] = ["5h", "7d"];
const machineWindows: Record<string, QuotaWindow | undefined> = { "5h": "5h", "7d": "7d", weekly: "7d" };
const labelWindows: Record<string, QuotaWindow | undefined> = {
  "5 hours": "5h", "5 hour": "5h", "5h": "5h",
  "7 days": "7d", "7 day": "7d", "7d": "7d", weekly: "7d", "weekly limit": "7d",
};
const windowScopeKeys: Record<string, true> = { windowId: true, sharedGroup: true, shared: true, provider: true };
const identityFields = [
  ["email", "accountId", "account"],
  ["orgName", "organizationName", "orgId", "organization"],
  ["projectName", "projectId", "project"],
  ["model"],
  ["tier", "serviceTier"],
  ["meter"],
];

function accountIdentity(scope: UsageLimitView["scope"]): string {
  const values: string[] = [];
  for (const fields of identityFields) {
    for (const field of fields) {
      const value = scope[field];
      if (typeof value !== "string" || value.length === 0) continue;
      if (!values.includes(value)) values.push(value);
      break;
    }
  }
  return values.join(" · ");
}

function quotaWindow(limit: UsageLimitView): QuotaWindow | undefined {
  if (limit.windowDurationMs !== undefined) {
    return limit.windowDurationMs === 18_000_000 ? "5h" : limit.windowDurationMs === 604_800_000 ? "7d" : undefined;
  }
  for (const id of [limit.windowId, limit.scope.windowId, limit.id]) {
    const key = typeof id === "string" ? id.toLowerCase() : "";
    const window = Object.hasOwn(machineWindows, key) ? machineWindows[key] : undefined;
    if (window) return window;
  }
  for (const label of [limit.windowLabel, limit.label]) {
    const key = label?.trim().toLowerCase() ?? "";
    const window = Object.hasOwn(labelWindows, key) ? labelWindows[key] : undefined;
    if (window) return window;
  }
  return undefined;
}

function QuotaRow({ window, limit, identity }: { window: QuotaWindow; limit?: UsageLimitView; identity?: string }) {
  const fraction = limit?.usedFraction;
  const measured = fraction !== undefined;
  const label = measured ? percent.format(fraction) : "Not reported";
  const progress = measured ? Math.min(100, Math.max(0, fraction * 100)) : undefined;
  return <div className="bb-omp-usage-quota" role="group" aria-label={`${window} limit${identity ? ` · ${identity}` : ""}`}>
    <div className="bb-omp-usage-heading">
      <span>{window} limit</span>
      <span className="bb-omp-usage-numeric">{label}{measured && fraction > 1 ? " · Over limit" : ""}</span>
    </div>
    {identity && <p className="bb-omp-usage-caption text-muted-foreground">{identity}</p>}
    <div className="bb-omp-usage-track" role={measured ? "progressbar" : undefined}
      aria-label={measured ? `${window} used${identity ? ` · ${identity}` : ""}` : undefined}
      aria-valuemin={measured ? 0 : undefined} aria-valuemax={measured ? 100 : undefined}
      aria-valuenow={progress} aria-valuetext={measured ? `${label} used` : undefined}
      aria-hidden={measured ? undefined : true}>
      {measured && <span className="bb-omp-usage-fill" style={{ width: `${progress}%` }} />}
    </div>
    {limit && (limit.resetsAt !== undefined || limit.resetLabel) && <p className="bb-omp-usage-caption text-muted-foreground">
      {limit.resetLabel ?? "Resets"}{limit.resetsAt !== undefined && <>: <Timestamp value={limit.resetsAt} /></>}
    </p>}
  </div>;
}

function CompactReport({ report, first }: { report: UsageSnapshot["reports"][number]; first: boolean }) {
  const groups = new Map<string, { identity: string; limits: UsageLimitView[] }>();
  for (const limit of report.limits) {
    const scope = Object.entries(limit.scope).filter(([key]) => !Object.hasOwn(windowScopeKeys, key)).sort(([a], [b]) => a.localeCompare(b));
    const key = JSON.stringify(scope);
    let group = groups.get(key);
    if (!group) {
      group = { identity: accountIdentity(limit.scope), limits: [] };
      groups.set(key, group);
    }
    group.limits.push(limit);
  }
  if (groups.size === 0) groups.set("", { identity: "", limits: [] });
  return <section className="bb-omp-usage-compact-report" aria-label={`${report.provider} usage summary`}>
    {!first && <header className="bb-omp-usage-heading bb-omp-usage-provider-heading">
      <div className="bb-omp-usage-provider">
        <h3>{report.provider}</h3>
        {report.subscriptionPlan && <span className="bb-omp-usage-caption text-muted-foreground">{report.subscriptionPlan}</span>}
      </div>
    </header>}
    {[...groups].map(([key, group]) => <section key={key} className="bb-omp-usage-account" aria-label={group.identity || `${report.provider} account`}>
      {group.identity && <p className="bb-omp-usage-caption text-muted-foreground">{group.identity}</p>}
      {quotaWindows.map((window) => {
        const limits = group.limits.filter((limit) => quotaWindow(limit) === window);
        return limits.length === 0 ? <QuotaRow key={window} window={window} /> : limits.map((limit, index) =>
          <QuotaRow key={`${window}:${index}`} window={window} limit={limit}
            identity={limits.length > 1 ? `${limit.label} · ${limit.id} · ${limit.unit} · quota ${index + 1}` : undefined} />);
      })}
    </section>)}
  </section>;
}

function Snapshot({ value, previous }: { value: UsageSnapshot; previous: boolean }) {
  return <div className="bb-omp-usage-snapshot">
    {previous && <p className="bb-omp-usage-caption text-muted-foreground">Showing previous results</p>}
    {value.reports.length === 0 && <p>No usage reports returned. Select Refresh to try again, or check Details.</p>}
    {value.reports.map((report, index) => <CompactReport key={index} report={report} first={index === 0} />)}
    <details className="bb-omp-usage-details">
      <summary>Details</summary>
      <div className="bb-omp-usage-detail-content">
    <div className="bb-omp-usage-observation text-muted-foreground">
      <p>{previous ? "Previous results collected: " : "Collected: "}<Timestamp value={value.collectedAt} /></p>
      <p>OMP output generated: <Timestamp value={value.generatedAt} /></p>
    </div>
    {value.reports.map((report, index) => <section key={index} className="bb-omp-usage-report" aria-label={`${report.provider} usage report`}>
      <div className="bb-omp-usage-heading"><h4>{report.provider}</h4>{report.subscriptionPlan && <span>{report.subscriptionPlan}</span>}</div>
      <p className="text-muted-foreground">Report fetched: <Timestamp value={report.fetchedAt} /></p>
      {report.notes.length > 0 && <ul className="bb-omp-usage-notes">{report.notes.map((note, i) => <li key={i}>{note}</li>)}</ul>}
      {report.limits.length === 0 && <p>No limits reported for this provider.</p>}
      {report.limits.map((limit, i) => <Limit key={`${limit.id}:${i}`} limit={limit} />)}
    </section>)}
    {value.notices.length > 0 && <section className="bb-omp-usage-report" aria-label="Coverage notices">
      <h3>Coverage notices</h3>
      <ul className="bb-omp-usage-notes">{value.notices.map((notice, i) => <li key={i}>
        <strong>{notice.provider}: {notice.label}</strong>
        <p>{notice.kind === "missing" ? "Usage unavailable" : notice.kind === "disabled" ? "Credential disabled" : "Policy restriction"}</p>
        {notice.detail && <p>{notice.detail}</p>}
      </li>)}</ul>
    </section>}
    {value.capacity.length > 0 && <section className="bb-omp-usage-report" aria-label="Account capacity">
      <h3>Account capacity</h3>
      <p className="text-muted-foreground">Account equivalents, not quota percentages.</p>
      {value.capacity.map((capacity, i) => <div key={i} className="bb-omp-usage-limit">
        <h4>{capacity.provider} · {capacity.window}</h4>
        <dl className="bb-omp-usage-quantities">
          <div><dt>Accounts</dt><dd>{amount(capacity.accounts)}</dd></div>
          <div><dt>Used equivalents</dt><dd>{amount(capacity.usedAccounts)}</dd></div>
          <div><dt>Remaining equivalents</dt><dd>{amount(capacity.remainingAccounts)}</dd></div>
        </dl>
      </div>)}
    </section>}
      </div>
    </details>
  </div>;
}

export function UsagePopup({ threadId }: { threadId: string }) {
  const composer = useComposer();
  const sdk = useSdk();
  const pluginId = experimental_usePluginId();
  const closeRef = useRef<HTMLButtonElement>(null);
  const request = useRef<AbortController | null>(null);
  const generation = useRef(0);
  const alive = useRef(false);
  const openingIdentity = useRef(JSON.stringify([composer.key, composer.scope])).current;
  const [snapshot, setSnapshot] = useState<UsageSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const firstReport = snapshot?.reports[0];
  const current = () => alive.current && JSON.stringify([composer.key, composer.scope]) === openingIdentity;

  const cancel = () => {
    generation.current++;
    request.current?.abort();
    request.current = null;
  };
  const collect = async () => {
    if (!current() || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    const epoch = ++generation.current;
    setLoading(true);
    setError(null);
    try {
      const result = await sdk.plugins.callRpc({
        pluginId, method: "collect", input: { threadId },
        outputSchema: rpcContract.collect.output, signal: controller.signal,
      });
      if (!current() || controller.signal.aborted || generation.current !== epoch) return;
      if (result.status === "ok") setSnapshot(result.value);
      else setError(result.error.message);
    } catch {
      if (!current() || controller.signal.aborted || generation.current !== epoch) return;
      setError("Couldn't reach the usage collector. Check the thread's host connection, then select Refresh.");
    } finally {
      if (current() && generation.current === epoch) {
        request.current = null;
        setLoading(false);
      }
    }
  };

  useLayoutEffect(() => {
    alive.current = true;
    closeRef.current?.focus({ preventScroll: true });
    return () => { alive.current = false; cancel(); };
  }, []);
  // The parent keys this component by composer identity. Collection runs only on mount or Refresh.
  useEffect(() => { void collect(); }, []);

  const controls = <div className="bb-omp-usage-controls">
    <Button type="button" variant="ghost" size="sm" disabled={loading} onClick={() => void collect()}>Refresh</Button>
    <Button ref={closeRef} type="button" variant="ghost" size="icon" aria-label="Close OMP usage" onClick={() => {
      cancel();
      composer.experimental_closePopup();
    }}><Icon name="X" aria-hidden="true" className="size-4" /></Button>
  </div>;

  return <section data-bb-plugin="omp-usage" className="bb-omp-usage-popup bg-popover text-popover-foreground" aria-label="OMP usage"
    onMouseDown={(event) => {
      // The composer otherwise focuses its editor on plain content and dismisses this popup.
      event.stopPropagation();
    }}>
    <header className="bb-omp-usage-heading bb-omp-usage-provider-heading">
      <div className="bb-omp-usage-provider">
        <h3>{firstReport?.provider ?? (loading ? "Collecting usage…" : error ? "Usage unavailable" : "No usage reports")}</h3>
        {firstReport?.subscriptionPlan && <span className="bb-omp-usage-caption text-muted-foreground">{firstReport.subscriptionPlan}</span>}
      </div>
      {controls}
    </header>
    {loading && <p role="status">{snapshot ? "Refreshing… Previous results remain below." : "Collecting usage…"}</p>}
    {error && <div role="alert" className="bb-omp-usage-error">
      <h3>Couldn't collect usage</h3><p>{error}</p>
      <p>Check the thread's host and ACP launcher, then select Refresh.</p>
    </div>}
    {snapshot && <Snapshot value={snapshot} previous={loading || error !== null} />}
  </section>;
}
