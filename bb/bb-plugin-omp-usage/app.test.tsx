// @vitest-environment jsdom
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useComposer, type PluginComposerApi, type PluginComposerScope } from "@get-bb/plugin-sdk/app";
import { loadPluginApp, renderSlot, type RenderSlotOptions } from "@get-bb/plugin-sdk/testing/app";
import { experimental_makeActionContext } from "@get-bb/plugin-sdk/testing";
import { rpcContract, type CollectionResult, type UsageLimitView, type UsageSnapshot } from "./contract";

const threadScope: Extract<PluginComposerScope, { kind: "thread" }> = { kind: "thread", threadId: "omp-thread", projectId: "project", environmentId: "environment" };
const timestamp = 1_800_000_000_000;
function snapshot(provider = "Anthropic"): UsageSnapshot {
  return {
    generatedAt: timestamp, collectedAt: timestamp + 1000,
    reports: [{
      provider, fetchedAt: timestamp - 60_000, subscriptionPlan: "Pro", notes: ["Cached report"],
      limits: [{ id: "hour", label: "Hourly tokens", scope: { account: "work", organization: "team" }, unit: "tokens", used: 120, limit: 100, remaining: -20, usedFraction: 1.2, resetsAt: timestamp + 3_600_000, windowLabel: "One hour", resetLabel: "Regen", notes: ["Shared with the team"] }],
    }],
    notices: [{ kind: "missing", provider: "Other", label: "Personal account", detail: "No usage available" }],
    capacity: [{ provider, window: "Hourly", accounts: 2, usedAccounts: 1.2, remainingAccounts: 0.8 }],
  };
}
type Request = { method: string; input: { threadId: string }; signal?: AbortSignal };
type Handlers = {
  availability?: (request: Request) => unknown | Promise<unknown>;
  collect?: (request: Request) => unknown | Promise<unknown>;
};

async function setup({ handlers = {}, composer = {}, messageEditor = false }: {
  handlers?: Handlers;
  composer?: RenderSlotOptions["composer"];
  messageEditor?: boolean;
} = {}) {
  const app = await loadPluginApp(() => import("./app"));
  const registration = app.composerCustomizations[0]!;
  const Action = registration.actions![0]!.component;
  const Popup = registration.experimental_popups![0]!.component;
  let handle!: PluginComposerApi;
  // SDK renderSlot supplies the real hooks and composer. Only host-managed popup placement is emulated.
  // The documented SDK host excludes actions in sent-message editors, whose scope is otherwise "thread".
  function ComposerHostFixture() {
    const composer = useComposer();
    const [open, setOpen] = useState(false);
    const editorRef = useRef<HTMLTextAreaElement>(null);
    const popupRef = useRef<HTMLDivElement>(null);
    handle = composer;
    useEffect(() => {
      if (!open) return;
      const outside = (event: PointerEvent) => {
        if (event.target instanceof Node && !popupRef.current?.contains(event.target)) setOpen(false);
      };
      const escape = (event: KeyboardEvent) => {
        if (event.key === "Escape") setOpen(false);
      };
      document.addEventListener("pointerdown", outside, true);
      document.addEventListener("keydown", escape);
      return () => {
        document.removeEventListener("pointerdown", outside, true);
        document.removeEventListener("keydown", escape);
      };
    }, [open]);
    useLayoutEffect(() => {
      const originalOpen = composer.experimental_openPopup;
      const originalClose = composer.experimental_closePopup;
      composer.experimental_openPopup = (id) => {
        if (id !== registration.experimental_popups![0]!.id) return false;
        setOpen(true);
        return true;
      };
      composer.experimental_closePopup = () => { setOpen(false); return true; };
      return () => {
        composer.experimental_openPopup = originalOpen;
        composer.experimental_closePopup = originalClose;
      };
    }, [composer]);
    return <form onSubmit={(event) => event.preventDefault()} onMouseDown={(event) => {
      const interactive = "button,input,select,textarea,a,[contenteditable=true],[role=button],[role=menuitem]";
      if (event.target instanceof Element && !event.target.closest(interactive)) {
        event.preventDefault();
        editorRef.current?.focus();
      }
    }}>
      <textarea ref={editorRef} aria-label="Composer draft" defaultValue={composer.text}
        onFocus={() => setOpen(false)} />
      {!messageEditor && <Action />}
      {registration.plusMenu?.map((row) => <button key={row.id} type="button" onClick={() => {
        void row.run({ ...experimental_makeActionContext({ composer }), composer });
      }}>{row.label}</button>)}
      {open && <div ref={popupRef}><Popup /></div>}
    </form>;
  }
  const requests: Request[] = [];
  const callRpc = async <T,>(args: { method: string; input?: unknown; signal?: AbortSignal; outputSchema: { parse(value: unknown): T } }): Promise<T> => {
    const request = { ...args, input: rpcContract.availability.input.parse(args.input) };
    requests.push(request);
    const result = args.method === "availability"
      ? await (handlers.availability?.(request) ?? { eligible: true })
      : await (handlers.collect?.(request) ?? { status: "ok", value: snapshot() });
    return args.outputSchema.parse(result);
  };
  const slot = renderSlot({ component: ComposerHostFixture }, {}, {
    pluginId: "omp-usage-test", composer: { scope: threadScope, text: "", ...composer },
    sdk: { plugins: { callRpc } },
  });
  return { slot, requests, callRpc, getComposer: () => handle };
}

async function open() {
  fireEvent.click(await screen.findByRole("button", { name: "Show usage" }));
}
async function settled() {
  await waitFor(() => expect((screen.getByRole("button", { name: "Refresh" }) as HTMLButtonElement).disabled).toBe(false));
}

afterEach(() => { cleanup(); vi.useRealTimers(); });

describe("OMP composer eligibility", () => {
  it("hides until metadata establishes eligibility without collecting usage", async () => {
    const pending = Promise.withResolvers<{ eligible: boolean }>();
    const { requests } = await setup({ handlers: { availability: () => pending.promise } });
    expect(screen.queryByRole("button", { name: "Show usage" })).toBeNull();
    await act(async () => pending.resolve({ eligible: true }));
    expect(await screen.findByRole("button", { name: "Show usage" })).toBeTruthy();
    expect(requests.map((request) => request.method)).toEqual(["availability"]);
    expect(requests[0]!.input).toEqual({ threadId: "omp-thread" });
  });

  it("omits non-OMP threads and hides availability failures without raw errors", async () => {
    const first = await setup({ handlers: { availability: () => ({ eligible: false }) } });
    await act(async () => {});
    expect(screen.queryByRole("button", { name: "Show usage" })).toBeNull();
    expect(first.requests.map((request) => request.method)).toEqual(["availability"]);
    first.slot.lifecycle.unmount();
    await setup({ handlers: { availability: () => { throw new Error("secret launcher environment"); } } });
    await act(async () => {});
    expect(screen.queryByRole("button", { name: "Show usage" })).toBeNull();
    expect(screen.queryByText(/secret launcher/)).toBeNull();
  });

  it.each<PluginComposerScope>([
    { kind: "new-thread", projectId: "project" },
    { kind: "queued-message", threadId: "omp-thread", queuedMessageId: "queue", projectId: "project", environmentId: null },
    { kind: "threads", threadIds: ["omp-thread"], projectId: "project", environmentId: null },
  ])("doesn't read or collect for $kind composers", async (scope) => {
    const { requests } = await setup({ composer: { scope } });
    await act(async () => {});
    expect(screen.queryByRole("button", { name: "Show usage" })).toBeNull();
    expect(requests).toEqual([]);
  });

  it("has no message-editor invocation path under the SDK host action contract", async () => {
    const { requests } = await setup({ messageEditor: true });
    await act(async () => {});
    expect(screen.queryByRole("button", { name: "Show usage" })).toBeNull();
    expect(requests).toEqual([]);
  });

  it("ignores a late availability response after the owning thread changes", async () => {
    const old = Promise.withResolvers<{ eligible: boolean }>();
    const { slot, requests } = await setup({ handlers: { availability: ({ input }) => input.threadId === "omp-thread" ? old.promise : { eligible: false } } });
    await slot.behavior.setComposerScope({ ...threadScope, threadId: "non-omp-thread" });
    expect(requests[0]!.signal!.aborted).toBe(true);
    await act(async () => old.resolve({ eligible: true }));
    expect(screen.queryByRole("button", { name: "Show usage" })).toBeNull();
  });
});

describe("on-demand usage popup", () => {
  it("keeps content, native Details, and Refresh inside the popup without changing the draft", async () => {
    const { slot, requests } = await setup({ composer: { text: "Keep my draft" } });
    await open();
    await settled();
    const original = slot.inspection.composer.draft;
    const popup = screen.getByRole("region", { name: "OMP usage" });
    const content = within(popup).getByRole("heading", { name: "Anthropic", level: 3 });
    fireEvent.pointerDown(content);
    expect(fireEvent.mouseDown(content)).toBe(true);
    fireEvent.click(content);
    expect(screen.getByRole("region", { name: "OMP usage" })).toBe(popup);
    const summary = within(popup).getByText("Details");
    fireEvent.pointerDown(summary);
    expect(fireEvent.mouseDown(summary)).toBe(true);
    fireEvent.mouseUp(summary);
    fireEvent.click(summary);
    expect(summary.closest("details")!.open).toBe(true);
    expect(screen.getByRole("region", { name: "OMP usage" })).toBe(popup);
    const refresh = within(popup).getByRole("button", { name: "Refresh" });
    fireEvent.pointerDown(refresh);
    fireEvent.mouseDown(refresh);
    fireEvent.click(refresh);
    await settled();
    expect(requests.filter(({ method }) => method === "collect")).toHaveLength(2);
    expect(screen.getByRole("region", { name: "OMP usage" })).toBe(popup);
    fireEvent.click(within(popup).getByRole("button", { name: "Close OMP usage" }));
    expect(screen.queryByRole("region", { name: "OMP usage" })).toBeNull();
    expect(slot.inspection.composer.draft).toEqual(original);
    expect(slot.inspection.composer.submits).toEqual([]);
  });

  it("keeps host Escape, outside pointer, and editor-focus dismissal", async () => {
    await setup();
    await open();
    await settled();
    fireEvent.keyDown(screen.getByRole("button", { name: "Close OMP usage" }), { key: "Escape" });
    expect(screen.queryByRole("region", { name: "OMP usage" })).toBeNull();
    await open();
    await settled();
    fireEvent.pointerDown(screen.getByRole("textbox", { name: "Composer draft" }));
    expect(screen.queryByRole("region", { name: "OMP usage" })).toBeNull();
    await open();
    await settled();
    act(() => screen.getByRole("textbox", { name: "Composer draft" }).focus());
    expect(screen.queryByRole("region", { name: "OMP usage" })).toBeNull();
  });

  it("places controls only in the first provider heading across multiple reports", async () => {
    const value = snapshot("openai-codex");
    value.reports.push(snapshot("Anthropic").reports[0]!);
    await setup({ handlers: { collect: () => ({ status: "ok", value }) } });
    await open();
    await settled();
    const popup = screen.getByRole("region", { name: "OMP usage" });
    const first = within(popup).getByRole("heading", { name: "openai-codex", level: 3 }).parentElement!.parentElement!;
    expect(within(first).getByRole("button", { name: "Refresh" })).toBeTruthy();
    expect(within(first).getByRole("button", { name: "Close OMP usage" })).toBeTruthy();
    expect(within(first).getByText("Pro")).toBeTruthy();
    const second = within(popup).getByRole("heading", { name: "Anthropic", level: 3 }).parentElement!.parentElement!;
    expect(within(second).queryByRole("button")).toBeNull();
    expect(within(popup).getAllByRole("button", { name: "Refresh" })).toHaveLength(1);
    expect(within(popup).getAllByRole("button", { name: "Close OMP usage" })).toHaveLength(1);
  });

  it("preserves the focused controls when collection resolves and Refresh completes", async () => {
    const pending = Promise.withResolvers<CollectionResult>();
    let calls = 0;
    await setup({ handlers: { collect: () => ++calls === 1 ? pending.promise : { status: "ok", value: snapshot() } } });
    await open();
    const close = screen.getByRole("button", { name: "Close OMP usage" });
    const refresh = screen.getByRole("button", { name: "Refresh" });
    expect(document.activeElement).toBe(close);
    await act(async () => pending.resolve({ status: "ok", value: snapshot() }));
    await settled();
    expect(screen.getByRole("button", { name: "Close OMP usage" })).toBe(close);
    expect(document.activeElement).toBe(close);
    act(() => refresh.focus());
    fireEvent.click(refresh);
    await settled();
    expect(screen.getByRole("button", { name: "Refresh" })).toBe(refresh);
    expect(document.activeElement).toBe(refresh);
  });

  it("keeps labeled loading and failure controls available without a provider", async () => {
    const pending = Promise.withResolvers<CollectionResult>();
    await setup({ handlers: { collect: () => pending.promise } });
    await open();
    const loading = screen.getByRole("heading", { name: "Collecting usage…" }).parentElement!.parentElement!;
    expect((within(loading).getByRole("button", { name: "Refresh" }) as HTMLButtonElement).disabled).toBe(true);
    expect(within(loading).getByRole("button", { name: "Close OMP usage" })).toBeTruthy();
    await act(async () => pending.resolve({ status: "error", error: { code: "timeout", message: "Timed out" } }));
    await settled();
    const failed = screen.getByRole("heading", { name: "Usage unavailable" }).parentElement!.parentElement!;
    expect(within(failed).getByRole("button", { name: "Refresh" })).toBeTruthy();
    expect(within(failed).getByRole("button", { name: "Close OMP usage" })).toBeTruthy();
  });

  it("opens from an empty running composer without locking, modifying, or submitting the draft", async () => {
    const { slot } = await setup({ composer: { text: "", isRunning: true } });
    await open();
    await settled();
    const popup = screen.getByRole("region", { name: "OMP usage" });
    expect(within(popup).queryByText("OMP usage")).toBeNull();
    expect(within(popup).queryByText(/cached or partial reports/)).toBeNull();
    expect(within(popup).queryByRole("status")).toBeNull();
    expect(within(popup).getByRole("button", { name: "Refresh" })).toBeTruthy();
    expect(slot.inspection.composer.draft.text).toBe("");
    expect(slot.inspection.composer.inputLockCalls).toEqual([]);
    expect(slot.inspection.composer.submits).toEqual([]);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Close OMP usage" }));
  });

  it("preserves mentions and attachments while collecting and refreshing", async () => {
    const { slot } = await setup({ composer: {
      text: "Keep @thread",
      mentions: [{ kind: "thread", label: "@thread", threadId: "reference", from: 5, to: 12 }],
      attachments: [{ type: "localFile", path: "notes.txt", name: "notes.txt", sourceProjectId: "project", sizeBytes: 9 }],
    } });
    const original = slot.inspection.composer.draft;
    await open();
    await settled();
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await settled();
    fireEvent.click(screen.getByRole("button", { name: "Close OMP usage" }));
    expect(slot.inspection.composer.draft).toEqual(original);
    expect(slot.inspection.composer.attachmentCount).toBe(1);
    expect(slot.inspection.composer.inputLockCalls).toEqual([]);
    expect(slot.inspection.composer.submits).toEqual([]);
  });

  it("collects once per open and manual Refresh, never for draft edits, time, focus, or reconnect", async () => {
    const { slot, requests } = await setup({ composer: { text: "Keep my draft" } });
    await open();
    await settled();
    const original = slot.inspection.composer.draft;
    await slot.behavior.setComposerText("Keep my edited draft");
    await slot.behavior.setRealtimeConnectionState("reconnecting");
    await slot.behavior.setRealtimeConnectionState("connected");
    vi.useFakeTimers();
    await act(async () => {
      window.dispatchEvent(new Event("blur"));
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(60_000);
    });
    vi.useRealTimers();
    expect(requests.filter((request) => request.method === "collect")).toHaveLength(1);
    expect(requests.filter((request) => request.method === "availability")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await settled();
    expect(requests.filter((request) => request.method === "collect")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Close OMP usage" }));
    await open();
    await settled();
    expect(requests.filter((request) => request.method === "collect")).toHaveLength(3);
    expect(original.text).toBe("Keep my draft");
    expect(slot.inspection.composer.draft.text).toBe("Keep my edited draft");
    expect(slot.inspection.composer.inputLockCalls).toEqual([]);
    expect(slot.inspection.composer.submits).toEqual([]);
  });

  it("preserves previous results with observation labels during refresh and after failure", async () => {
    const next = Promise.withResolvers<CollectionResult>();
    let calls = 0;
    await setup({ handlers: { collect: () => ++calls === 1 ? { status: "ok", value: snapshot() } : next.promise } });
    await open();
    await settled();
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect((screen.getByRole("button", { name: "Refresh" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole("status").textContent).toBe("Refreshing… Previous results remain below.");
    expect(screen.getByText(/Previous results collected:/).querySelector("time")!.dateTime).toBe(new Date(timestamp + 1000).toISOString());
    expect(screen.getByRole("heading", { name: "Anthropic", level: 3 })).toBeTruthy();
    await act(async () => next.resolve({ status: "error", error: { code: "timeout", message: "Usage collection timed out." } }));
    await settled();
    const popup = screen.getByRole("region", { name: "OMP usage" });
    expect(within(popup).getByRole("alert").textContent).toContain("Usage collection timed out.");
    expect(within(popup).queryByText("OMP usage")).toBeNull();
    expect(within(popup).queryByText(/cached or partial reports/)).toBeNull();
    expect(within(popup).queryByRole("status")).toBeNull();
    expect(screen.getByRole("heading", { name: "Anthropic", level: 3 })).toBeTruthy();
    expect(screen.getByText(/Previous results collected:/).querySelector("time")!.dateTime).toBe(new Date(timestamp + 1000).toISOString());
  });

  it("cancels on close and ignores a late result after reopening", async () => {
    const old = Promise.withResolvers<CollectionResult>();
    let calls = 0;
    const { requests } = await setup({ handlers: { collect: () => ++calls === 1 ? old.promise : { status: "ok", value: snapshot("Current provider") } } });
    await open();
    const popup = screen.getByRole("region", { name: "OMP usage" });
    expect(within(popup).getByRole("status").textContent).toBe("Collecting usage…");
    expect(within(popup).queryByText("OMP usage")).toBeNull();
    expect(within(popup).queryByText(/cached or partial reports/)).toBeNull();
    const request = requests.find((request) => request.method === "collect")!;
    fireEvent.click(screen.getByRole("button", { name: "Close OMP usage" }));
    expect(request.signal!.aborted).toBe(true);
    await open();
    await settled();
    await act(async () => old.resolve({ status: "ok", value: snapshot("Old provider") }));
    expect(screen.queryByRole("heading", { name: "Old provider", level: 3 })).toBeNull();
    expect(screen.getByRole("heading", { name: "Current provider", level: 3 })).toBeTruthy();
  });

  it("cancels on unmount", async () => {
    const pending = Promise.withResolvers<CollectionResult>();
    const { slot, requests } = await setup({ handlers: { collect: () => pending.promise } });
    await open();
    const request = requests.find((request) => request.method === "collect")!;
    slot.lifecycle.unmount();
    expect(request.signal!.aborted).toBe(true);
    await act(async () => pending.resolve({ status: "ok", value: snapshot() }));
    expect(screen.queryByRole("region", { name: "OMP usage" })).toBeNull();
  });

  it("cancels and discards results when the popup's owning thread changes", async () => {
    const old = Promise.withResolvers<CollectionResult>();
    const { slot, requests } = await setup({ handlers: { collect: ({ input }) => input.threadId === "omp-thread" ? old.promise : { status: "ok", value: snapshot("New thread provider") } } });
    await open();
    const request = requests.find((request) => request.method === "collect")!;
    await slot.behavior.setComposerScope({ ...threadScope, threadId: "another-omp-thread" });
    expect(request.signal!.aborted).toBe(true);
    await settled();
    await act(async () => old.resolve({ status: "ok", value: snapshot("Old thread provider") }));
    expect(screen.queryByRole("heading", { name: "Old thread provider", level: 3 })).toBeNull();
    expect(screen.getByRole("heading", { name: "New thread provider", level: 3 })).toBeTruthy();
  });

  it("displays scopes, unknowns, overage, freshness, notes, coverage, and account equivalents", async () => {
    const value = snapshot();
    value.reports[0]!.limits.push({ id: "unknown", label: "Requests", scope: { account: "personal", shared: true }, unit: "requests", used: 0, notes: [] });
    value.notices.push({ kind: "disabled", provider: "Other", label: "Disabled account" }, { kind: "policy", provider: "Other", label: "Organization policy", detail: "Restricted by administrator" });
    await setup({ handlers: { collect: () => ({ status: "ok", value }) } });
    await open();
    await settled();
    const details = screen.getByText("Details").closest("details")!;
    expect(details.open).toBe(false);
    expect(screen.getByRole("article", { name: "Hourly tokens" }).closest("details")).toBe(details);
    fireEvent.click(screen.getByText("Details"));
    const hourly = screen.getByRole("article", { name: "Hourly tokens" });
    expect(within(hourly).getByText("work")).toBeTruthy();
    expect(within(hourly).getByText("team")).toBeTruthy();
    expect(within(hourly).getByText(/120%.*Over limit/)).toBeTruthy();
    expect(within(hourly).getByText("Overage: 20 tokens")).toBeTruthy();
    expect(within(hourly).getByText("Shared with the team")).toBeTruthy();
    expect(within(hourly).getByText(/^Regen:/).querySelector("time")!.dateTime).toBe(new Date(timestamp + 3_600_000).toISOString());
    expect(within(hourly).queryByText(/^Resets:/)).toBeNull();
    const unknown = screen.getByRole("article", { name: "Requests" });
    expect(within(unknown).getAllByText(/Unknown/)).toHaveLength(2);
    expect(within(unknown).getByText("personal")).toBeTruthy();
    expect(screen.getByText(/Report fetched:/).querySelector("time")!.dateTime).toBe(new Date(timestamp - 60_000).toISOString());
    expect(screen.getByText(/^Collected:/).querySelector("time")!.dateTime).toBe(new Date(timestamp + 1000).toISOString());
    expect(screen.getByText(/OMP output generated:/)).toBeTruthy();
    expect(screen.queryByText(/cached or partial reports/)).toBeNull();
    expect(screen.getByText("Cached report")).toBeTruthy();
    expect(screen.getByText("Credential disabled")).toBeTruthy();
    expect(screen.getByText("Policy restriction")).toBeTruthy();
    expect(screen.getByText("Usage unavailable")).toBeTruthy();
    expect(screen.getByText("Account equivalents, not quota percentages.")).toBeTruthy();
  });

  it.each([
    { id: "5h", label: "Tokens", expected: "5h" },
    { id: "weekly", label: "Tokens", expected: "7d" },
    { id: "opaque", label: "Tokens", windowId: "7d", expected: "7d" },
    { id: "opaque", label: "Tokens", scope: { windowId: "5h" }, expected: "5h" },
    { id: "opaque", label: "Tokens", windowDurationMs: 18_000_000, expected: "5h" },
    { id: "5h", label: "Tokens", windowDurationMs: 604_800_000, expected: "7d" },
    { id: "opaque", label: "5 hours", expected: "5h" },
    { id: "opaque", label: "Weekly limit", expected: "7d" },
  ])("recognizes compact windows from $id / $label", async ({ expected, ...metadata }) => {
    const value = snapshot();
    value.reports[0]!.limits = [{ scope: {}, unit: "tokens", notes: [], usedFraction: 0.25, ...metadata }];
    await setup({ handlers: { collect: () => ({ status: "ok", value }) } });
    await open();
    await settled();
    const report = screen.getByRole("region", { name: "Anthropic usage summary" });
    const row = within(report).getByRole("group", { name: `${expected} limit` });
    expect(within(row).getByText("25%")).toBeTruthy();
    expect(within(row).getByRole("progressbar").getAttribute("aria-valuenow")).toBe("25");
    expect(within(report).getByText("Not reported")).toBeTruthy();
  });

  it.each([
    { label: "Seven hour quota", windowLabel: "7h" },
    { label: "Weekly dollars", unit: "USD" },
    { label: "constructor", windowId: "constructor" },
    { label: "__proto__", windowId: "__proto__" },
    { label: "Weekly limit", windowDurationMs: 25_200_000, windowId: "weekly" },
  ])("keeps unmatched $label only in collapsed Details", async (metadata) => {
    const value = snapshot();
    value.reports[0]!.limits = [{ id: "unmatched", scope: {}, unit: "tokens", notes: [], usedFraction: 0.7, ...metadata }];
    await setup({ handlers: { collect: () => ({ status: "ok", value }) } });
    await open();
    await settled();
    const report = screen.getByRole("region", { name: "Anthropic usage summary" });
    expect(within(report).queryByRole("progressbar")).toBeNull();
    expect(within(report).getAllByText("Not reported")).toHaveLength(2);
    expect(within(report).queryByText(metadata.label)).toBeNull();
    expect(screen.getByText(metadata.label).closest("details")!.open).toBe(false);
  });

  it("distinguishes unknown from zero and preserves overage without inflating the progress range", async () => {
    const value = snapshot();
    value.reports[0]!.limits = [
      { id: "5h", label: "5 hours", scope: { account: "work" }, unit: "tokens", usedFraction: 0, resetLabel: "Regen", resetsAt: timestamp, notes: [] },
      { id: "7d", label: "7 days", scope: { account: "work" }, unit: "tokens", used: 0, notes: [] },
      { id: "5h", label: "5 hours", scope: { account: "personal" }, unit: "tokens", usedFraction: 1.2, notes: [] },
      { id: "7d", label: "7 days", scope: { account: "personal" }, unit: "tokens", usedFraction: 1, resetsAt: timestamp, notes: [] },
    ];
    await setup({ handlers: { collect: () => ({ status: "ok", value }) } });
    await open();
    await settled();
    const work = screen.getByRole("region", { name: "work" });
    const personal = screen.getByRole("region", { name: "personal" });
    expect(within(work).getByText("0%")).toBeTruthy();
    expect(within(work).getByText(/^Regen:/).querySelector("time")!.dateTime).toBe(new Date(timestamp).toISOString());
    expect(within(work).queryByText(/^Resets:/)).toBeNull();
    expect(within(personal).getByText(/^Resets:/)).toBeTruthy();
    expect(within(work).getByRole("progressbar").getAttribute("aria-valuenow")).toBe("0");
    const unknown = within(work).getByRole("group", { name: "7d limit" });
    expect(within(unknown).getByText("Not reported")).toBeTruthy();
    expect(within(unknown).queryByRole("progressbar")).toBeNull();
    const overage = within(personal).getByRole("progressbar", { name: "5h used" });
    expect(overage.getAttribute("aria-valuenow")).toBe("100");
    expect(overage.getAttribute("aria-valuetext")).toBe("120% used");
    expect(within(personal).getByText("120% · Over limit")).toBeTruthy();
    expect(within(personal).getByRole("progressbar", { name: "7d used" }).getAttribute("aria-valuetext")).toBe("100% used");
  });

  it("pairs windows for the same account despite window-specific sharing metadata", async () => {
    const value = snapshot();
    const scope = { email: "work@example.test", accountId: "account-1", orgName: "Team", orgId: "org-1", provider: "Anthropic" };
    value.reports[0]!.limits = [
      { id: "short", label: "Short quota", scope: { ...scope, windowId: "5h", sharedGroup: "short-pool", shared: true }, unit: "tokens", usedFraction: 0.2, notes: [] },
      { id: "long", label: "Weekly quota", scope: { ...scope, windowId: "7d", sharedGroup: "long-pool", shared: false }, unit: "tokens", usedFraction: 0.6, notes: [] },
    ];
    await setup({ handlers: { collect: () => ({ status: "ok", value }) } });
    await open();
    await settled();
    const report = screen.getByRole("region", { name: "Anthropic usage summary" });
    const account = within(report).getByRole("region", { name: "work@example.test · Team" });
    expect(within(account).getByRole("group", { name: "5h limit" }).textContent).toContain("20%");
    expect(within(account).getByRole("group", { name: "7d limit" }).textContent).toContain("60%");
    expect(within(report).queryByText("Not reported")).toBeNull();
    expect(within(report).queryByText(/provider:|shared:|sharedGroup:|short-pool|long-pool|account-1|org-1/)).toBeNull();
    fireEvent.click(screen.getByText("Details"));
    expect(screen.getByText("short-pool")).toBeTruthy();
    expect(screen.getByText("long-pool")).toBeTruthy();
  });

  it("retains duplicate meters and model scopes rather than selecting or averaging quotas", async () => {
    const value = snapshot();
    const limit: UsageLimitView = { id: "5h", label: "Requests", scope: { account: "work", model: "sonnet" }, unit: "requests", usedFraction: 0.2, notes: [] };
    value.reports[0]!.limits = [
      limit,
      { ...limit, id: "tokens", label: "Tokens", windowId: "5h", unit: "tokens", usedFraction: 0.8 },
      { ...limit, scope: { account: "work", model: "opus" }, usedFraction: 0.4 },
    ];
    await setup({ handlers: { collect: () => ({ status: "ok", value }) } });
    await open();
    await settled();
    const sonnet = screen.getByRole("region", { name: "work · sonnet" });
    expect(within(sonnet).getByText("20%")).toBeTruthy();
    expect(within(sonnet).getByText("80%")).toBeTruthy();
    expect(within(sonnet).getByRole("group", { name: /5h limit · Requests/ })).toBeTruthy();
    expect(within(sonnet).getByRole("group", { name: /5h limit · Tokens/ })).toBeTruthy();
    expect(within(sonnet).getByText("Not reported")).toBeTruthy();
    const opus = screen.getByRole("region", { name: "work · opus" });
    expect(within(opus).getByText("40%")).toBeTruthy();
    expect(within(opus).getByText("Not reported")).toBeTruthy();
  });

  it("presents empty reports and sanitized transport failures without fabricated coverage", async () => {
    let calls = 0;
    await setup({ handlers: { collect: () => {
      if (++calls > 1) throw new Error("secret token and raw stderr");
      return { status: "ok", value: { ...snapshot(), reports: [], notices: [], capacity: [] } };
    } } });
    await open();
    await settled();
    expect(screen.getByText(/No usage reports returned/)).toBeTruthy();
    const emptyHeading = screen.getByRole("heading", { name: "No usage reports" }).parentElement!.parentElement!;
    expect(within(emptyHeading).getByRole("button", { name: "Refresh" })).toBeTruthy();
    expect(within(emptyHeading).getByRole("button", { name: "Close OMP usage" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await settled();
    expect(screen.getByRole("alert").textContent).toContain("Check the thread's host connection");
    expect(screen.queryByText(/secret token/)).toBeNull();
  });
});
