// @vitest-environment jsdom
import { createHash } from "node:crypto";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { PluginTimelineRendererProps } from "@get-bb/plugin-sdk/app";
import {
  DEFAULT_COLLECTION_LIMITS, comparisonIdentitySchema, reportSchema, rpcContract,
  type ComparisonIdentity, type EvidencePreview, type Outcome, type ReportLookup, type ReviewReport, type RpcInput, type RunView,
} from "./contract";
import { Report } from "./components/Report";

const ok = <T,>(value: T): Outcome<T> => ({ schemaVersion: 1, status: "ok", value });
const baseText = "export const value = 1;\n";
const finalText = "export const value = 2;\n";
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
interface ReviewFixture { comparison: ComparisonIdentity; report: ReviewReport }
function fixture() {
  const metadata = { schemaVersion: 1, repositoryRoot: "/work/app", selectedRef: "refs/heads/main", targetCommit: "a".repeat(40), headCommit: "b".repeat(40), mergeBaseCommit: "c".repeat(40) };
  const revision = {
    schemaVersion: 1, oldPath: "src/value.ts", newPath: "src/value.ts",
    base: { mode: "100644", content: { state: "present", digest: digest(baseText), byteLength: baseText.length } },
    final: { mode: "100644", content: { state: "present", digest: digest(finalText), byteLength: finalText.length } },
  };
  const file = { schemaVersion: 1, pathId: "p0", path: "src/value.ts", previousPath: null, changeKind: "modified", binary: false, origin: "tracked", revision, revisionFingerprint: "d".repeat(64), textItemIds: ["source-base", "source-final"], omissionReasons: [] };
  const comparison = comparisonIdentitySchema.parse({
    schemaVersion: 1, environmentId: "environment-1", hostId: "host-remote", repositoryId: "repo-1",
    capture: { schemaVersion: 1, captureId: "capture-1", comparison: metadata, capturedAt: 100, fingerprint: "e".repeat(64), limits: DEFAULT_COLLECTION_LIMITS,
      manifest: { schemaVersion: 1, files: [file], completeness: "complete", remainingCount: 0, limitsReached: [] } },
  });
  const evidence = (["base", "final"] as const).map((side) => ({
    schemaVersion: 1, evidenceId: side === "base" ? "server-base-934" : "server-final-251", captureId: "capture-1", path: file.path, side,
    digest: digest(side === "base" ? baseText : finalText), range: { start: 1, end: 1 }, role: "observation", relationship: { kind: "changed", pathId: "p0" },
    mode: "100644", byteLength: (side === "base" ? baseText : finalText).length, lineCount: 1, validation: "validated", validatedAt: 101, unavailableReason: null,
  }));
  const reference = { schemaVersion: 1, evidenceId: "server-final-251", path: file.path, side: "final", digest: digest(finalText), range: { start: 1, end: 1 }, role: "observation", relationship: { kind: "changed", pathId: "p0" } };
  const report = reportSchema.parse({
    schemaVersion: 1, reportId: "report-1", runId: "run-1", threadId: "thread-1", generation: 1, publishedAt: 102,
    comparison: { schemaVersion: 1, environmentId: comparison.environmentId, hostId: comparison.hostId, repositoryId: comparison.repositoryId,
      capture: { schemaVersion: 1, captureId: "capture-1", comparison: metadata, capturedAt: 100, fingerprint: "e".repeat(64), manifestCompleteness: "complete", capturedFileCount: 1, remainingCount: 0 } },
    execution: { schemaVersion: 1, providerId: "provider", model: "model", permissionMode: "auto", reasoningLevel: "high", serviceTier: "default", sessionOptions: {} },
    groups: [{ id: "group-value", title: "Change the exported value", explanation: "Consumers now receive two instead of one.", attention: "high", attentionReason: "Callers may rely on the previous value.", keyToReview: "Check callers that compare this value with one.", files: [{ pathId: "p0" }], crossReferences: [],
      questions: [{ id: "question-1", question: "Should every caller receive two?", observations: ["The exported value changed."], uncertainty: "The intended caller contract needs human clarification.", references: [reference] }], influence: [] }],
    unclassified: { files: [], reason: null }, evidence, empty: false,
    coverage: { schemaVersion: 1, collectionCompleteness: "complete", collectedMetadataFiles: 1, suppliedTextFiles: 1, suppliedTextBytes: baseText.length + finalText.length, analyzedPathIds: ["p0"], metadataOnlyFiles: 0, omittedFiles: 0, omissions: [], remainingCount: 0,
      investigation: { completeness: "incomplete", additionalFilesRead: null, additionalTextBytes: null, elapsedMilliseconds: null, limitsReached: ["Investigation time guidance reached"], unfinishedWork: ["Inspect unchanged consumers."] } },
  });
  return { comparison, report };
}
const row: PluginTimelineRendererProps = {
  row: { id: "row-1", threadId: "thread-1", turnId: null, kind: "hand-review/selection", toolName: null, status: "completed", startedAt: 1, completedAt: 102 },
  thread: { id: "thread-1", providerId: "provider" }, payload: { schemaVersion: 1, runId: "run-1", description: "Review the captured comparison" }, presentation: null, Original: () => null,
};
async function setup(options: { mutate?: (data: ReviewFixture) => void } = {}) {
  const app = await loadPluginApp(() => import("./app"));
  const data = fixture();
  options.mutate?.(data);
  let lookup: ReportLookup = { schemaVersion: 1, state: "available", ...data };
  const run: RunView = { schemaVersion: 1, threadId: "thread-1", runId: "run-1", generation: 1, state: "completed", comparison: data.comparison.capture.comparison, reportId: "report-1", workerState: "stopped", failure: null, createdAt: 1, updatedAt: 102, finishedAt: 102 };
  const getEvidence = vi.fn(async (input: RpcInput<"getEvidence">): Promise<Outcome<EvidencePreview>> => {
    const evidence = data.report.evidence.find((item) => item.evidenceId === input.evidenceId)!;
    return ok({ schemaVersion: 1, state: "available", evidence, text: evidence.side === "base" ? baseText : finalText, source: evidence.side === "base" ? "verified_base" : "verified_final" });
  });
  const deleteReport = vi.fn(async () => {
    lookup = { schemaVersion: 1, state: "deleted", reportId: "report-1", deletedAt: 104, description: "Review report deleted" };
    return ok({ schemaVersion: 1 as const, reportId: "report-1", deletedAt: 104 });
  });
  const getViewedMappings = vi.fn(async () => ok({ schemaVersion: 1 as const, mappings: [] }));
  const slot = renderSlot<PluginTimelineRendererProps, Pick<typeof rpcContract, "getRun" | "getReport" | "getEvidence" | "getViewedMappings" | "deleteReport">>(app.timelineRenderers[0]!, row, {
    context: { threadId: "thread-1", projectId: "project-1" }, composer: { text: "My existing question" },
    rpc: { getRun: async () => ok(run), getReport: async () => ok(lookup), getEvidence, deleteReport,
      getViewedMappings },
  });
  await screen.findByRole("article", { name: "Manual review report" });
  return { slot, data, getEvidence, getViewedMappings, deleteReport };
}
function expandDisclosure(label: string) {
  const disclosure = screen.getByText(label).closest("details")!;
  disclosure.open = true;
  fireEvent(disclosure, new Event("toggle"));
  return disclosure;
}
function expectPlainFiles(disclosure: HTMLElement) {
  const list = within(disclosure).getByRole("list");
  expect(list.querySelector("details, summary, button, a, [role='button'], [role='link']")).toBeNull();
  expect(screen.queryByText(/Viewed|Checking native|Renamed from/)).toBeNull();
}
afterEach(cleanup);

describe("captured review presentation and explicit human actions", () => {
  it("keeps panel citations readable without source controls or chat-only Ask actions", async () => {
    const data = fixture();
    data.report.threadId = "panel-review";
    const getEvidence = vi.fn();
    const slot = renderSlot({ component: Report }, { ...data, panel: true }, {
      composer: { scope: { kind: "thread", threadId: "source-thread", projectId: "project-1", environmentId: "source-env" }, text: "My existing question" },
      rpc: { getViewedMappings: async () => ok({ schemaVersion: 1, mappings: [] }), getEvidence },
    });
    expect(screen.queryByRole("region", { name: "Native Viewed availability" })).toBeNull();
    expect(screen.getByRole("heading", { name: "Review summary" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Start Review" })).toBeNull();
    expect(screen.getByText("Should every caller receive two?")).toBeTruthy();
    const disclosure = screen.getByText("Changed files (1)").closest("details")!;
    disclosure.open = true;
    fireEvent(disclosure, new Event("toggle"));
    expectPlainFiles(disclosure);
    const citation = screen.getByText("src/value.ts:1–1 (final, observation)");
    expect(citation.closest("a, button, [role='link'], [role='button']")).toBeNull();
    fireEvent.click(citation);
    expect(screen.queryByRole("button", { name: /Inspect captured source/ })).toBeNull();
    expect(screen.queryByRole("region", { name: "Captured source preview" })).toBeNull();
    expect(screen.queryByRole("link")).toBeNull();
    expect(getEvidence).not.toHaveBeenCalled();
    expect(slot.inspection.navigateCalls).toEqual([]);
    expect(screen.queryByRole("button", { name: /Ask about/ })).toBeNull();
    expect(screen.queryByText(/invoking chat|Ask actions only fill the composer/)).toBeNull();
    expect(screen.queryByText(/Viewed/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Rerun full analysis" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Delete report" })).toBeNull();
    expect(slot.inspection.composer.text).toBe("My existing question");
    expect(slot.inspection.composer.submits).toEqual([]);
    expect(slot.inspection.composer.selections).toEqual([]);
  });

  it("keeps explanations and Key to review visible while changed files start collapsed", async () => {
    await setup();
    expect(screen.getByText("Consumers now receive two instead of one.")).toBeTruthy();
    expect(screen.getByText("Check callers that compare this value with one.")).toBeTruthy();
    const disclosure = screen.getByText("Changed files (1)").closest("details")!;
    expect(disclosure.open).toBe(false);
    expect(screen.queryByRole("region", { name: "Coverage and omissions" })).toBeNull();
    expect(screen.queryByRole("heading", { name: /coverage/i })).toBeNull();
    expect(screen.queryByText("Inspect unchanged consumers.")).toBeNull();
    expect(screen.queryByText(/Historical captured result|Captured result|Published|immutable report/)).toBeNull();
    expect(screen.queryByText(/Base mode|Final mode|Investigation|downstream effects remain unknown|No findings doesn't prove correctness/)).toBeNull();
    expect(screen.queryByText("Review the captured comparison")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Analysis completed" })).toBeNull();
    expect(screen.queryByRole("region", { name: /Influence/ })).toBeNull();
    expect(screen.queryByLabelText("Group Viewed controls")).toBeNull();
    expect(screen.queryByRole("button", { name: /group Viewed|Group Viewed/ })).toBeNull();
    expect(screen.queryByText("/work/app")).toBeNull();
    expect(screen.queryByText("host-remote")).toBeNull();
    expect(screen.queryByText("environment-1")).toBeNull();
    expect(screen.queryByText("refs/heads/main")).toBeNull();
    expect(screen.queryByLabelText("Details for src/value.ts")).toBeNull();
  });

  it("orders attention high, medium, low stably without mutating the report", async () => {
    const data = fixture();
    const template = data.report.groups[0]!;
    data.report.groups = [
      { ...template, id: "low-first", title: "Low first", attention: "low", files: [{ pathId: "p0" }], questions: [] },
      { ...template, id: "high-first", title: "High first", attention: "high", files: [{ pathId: "p1" }], questions: [] },
      { ...template, id: "medium", title: "Medium", attention: "medium", files: [{ pathId: "p2" }], questions: [] },
      { ...template, id: "high-second", title: "High second", attention: "high", files: [{ pathId: "p3" }], questions: [] },
      { ...template, id: "low-second", title: "Low second", attention: "low", files: [{ pathId: "p4" }], questions: [] },
    ];
    const file = data.comparison.capture.manifest.files[0]!;
    data.comparison.capture.manifest.files = data.report.groups.map((group, index) => ({ ...file, pathId: `p${index}`, path: `src/${group.id}.ts` }));
    const before = JSON.stringify(data.report);
    Object.freeze(data.report.groups);
    for (const group of data.report.groups) Object.freeze(group);
    renderSlot({ component: Report }, data, {
      rpc: { getViewedMappings: async () => ok({ schemaVersion: 1, mappings: [] }) },
    });
    expect(screen.getAllByRole("heading", { level: 3 }).map((node) => node.textContent)).toEqual([
      "High first", "High second", "Medium", "Low first", "Low second",
    ]);
    expect(JSON.stringify(data.report)).toBe(before);
    expect(screen.queryByText(/Viewed/)).toBeNull();
  });

  it("lists each changed file once with a basename and optional inline directory, without related-file duplicates", async () => {
    const { data } = await setup({ mutate: ({ comparison, report }) => {
      const file = comparison.capture.manifest.files[0]!;
      comparison.capture.manifest.files.push({
        ...file, pathId: "p1", path: "README.md",
        revision: { ...file.revision, oldPath: "README.md", newPath: "README.md" }, textItemIds: [],
      });
      report.comparison.capture.capturedFileCount = 2;
      report.coverage.collectedMetadataFiles = 2;
      report.groups[0]!.crossReferences = ["p1"];
      report.groups.push({
        ...report.groups[0]!, id: "docs", title: "Explain the value", attention: "low",
        files: [{ pathId: "p1" }], crossReferences: ["p0"], questions: [], influence: [],
      });
    } });
    const groups = [screen.getByRole("region", { name: "Change the exported value" }), screen.getByRole("region", { name: "Explain the value" })];
    for (const group of groups) {
      const disclosures = within(group).getAllByText("Changed files (1)");
      expect(disclosures).toHaveLength(1);
      const disclosure = disclosures[0]!.closest("details")!;
      expect(disclosure.open).toBe(false);
      disclosure.open = true;
      fireEvent(disclosure, new Event("toggle"));
      expect(within(disclosure).getAllByRole("listitem")).toHaveLength(1);
    }
    const nested = within(groups[0]!.querySelector("details")!).getByRole("listitem");
    const root = within(groups[1]!.querySelector("details")!).getByRole("listitem");
    expect(within(nested).getByText("value.ts")).toBeTruthy();
    expect(within(nested).getByText("src")).toBeTruthy();
    expect(root.textContent).toBe("README.md");
    for (const group of groups) expectPlainFiles(group.querySelector("details")!);
    expect(screen.queryByText(/Related files in other groups/)).toBeNull();
    expect(screen.queryByRole("button", { name: /Inspect captured source for/ })).toBeNull();
    expect(data.report.groups.map((group) => group.crossReferences)).toEqual([["p1"], ["p0"]]);
  });

  it.each([false, true])("keeps changed and unclassified files plain without loading Viewed mappings (panel=%s)", (panel) => {
    const data = fixture();
    const file = data.comparison.capture.manifest.files[0]!;
    file.previousPath = "old/value.ts";
    data.comparison.capture.manifest.files.push({ ...file, pathId: "p1", path: "README.md", previousPath: null });
    data.report.unclassified = { files: [{ pathId: "p1" }], reason: "Intent needs human clarification." };
    const getViewedMappings = vi.fn();
    renderSlot({ component: Report }, { ...data, panel }, {
      rpc: { getViewedMappings },
    });
    const changed = expandDisclosure("Changed files (1)");
    const unclassified = expandDisclosure("Unclassified files (1)");
    expectPlainFiles(changed);
    expectPlainFiles(unclassified);
    expect(within(changed).getByText("value.ts")).toBeTruthy();
    expect(within(changed).getByText("src")).toBeTruthy();
    expect(within(unclassified).getByRole("listitem").textContent).toBe("README.md");
    expect(getViewedMappings).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /Ask about .*file|Ask about src/ })).toBeNull();
  });

  it("adds explicit report context to the existing draft without sending or resolving questions", async () => {
    const { slot, data } = await setup({ mutate: ({ report }) => {
      report.groups[0]!.influence = [{
        id: "influence-callers", observedDependency: "Unchanged consumers import the exported value.",
        possibleConsequence: "Equality checks against one may change behavior.",
        recommendation: "Inspect each consumer before accepting the new value.",
        uncertainty: "Consumer expectations haven't been established.",
        references: report.groups[0]!.questions[0]!.references,
      }];
    } });
    fireEvent.click(screen.getByRole("button", { name: "Ask about this group" }));
    expect(slot.inspection.composer.text).toContain("My existing question");
    expect(slot.inspection.composer.text).toContain("Report: report-1; capture: capture-1");
    expect(slot.inspection.composer.text).toContain("review group group-value");
    expect(slot.inspection.composer.text).toContain("historical captured report");
    const quoted = slot.inspection.composer.text.split("\n").find((line) => line.startsWith("> {"))!;
    const context = JSON.parse(quoted.slice(2));
    expect(context.selection.group).toEqual(data.report.groups[0]);
    expect(context.selection.group.explanation).toBe("Consumers now receive two instead of one.");
    expect(context.selection.group.questions[0].question).toBe("Should every caller receive two?");
    expect(context.selection.group.influence[0].observedDependency).toBe("Unchanged consumers import the exported value.");
    expect(context.selection.group.influence[0].recommendation).toBe("Inspect each consumer before accepting the new value.");
    expect(context.report).toMatchObject({
      reportId: "report-1", runId: "run-1", threadId: "thread-1", comparison: data.report.comparison,
    });
    expect(context.evidence).toEqual(data.report.evidence);
    expect(context.coverage).toEqual(data.report.coverage);
    expect(context.selectedFile).toBeNull();
    expect(slot.inspection.composer.submits).toEqual([]);
    expect(screen.getByText("Should every caller receive two?")).toBeTruthy();
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("lists unclassified changes without editing the draft or inventing a group", async () => {
    const { slot, getViewedMappings } = await setup({ mutate: ({ report }) => {
      report.groups = [];
      report.unclassified = { files: [{ pathId: "p0" }], reason: "Intent needs human clarification." };
    } });
    const disclosure = expandDisclosure("Unclassified files (1)");
    expectPlainFiles(disclosure);
    expect(screen.getByText("Intent needs human clarification.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Ask about/ })).toBeNull();
    expect(screen.queryByText(/Ask actions only fill/)).toBeNull();
    expect(getViewedMappings).not.toHaveBeenCalled();
    expect(slot.inspection.composer.text).toBe("My existing question");
    expect(slot.inspection.composer.submits).toEqual([]);
  });

  it("renders question and influence citations as plain text without loading or navigating source", async () => {
    const { slot, getEvidence } = await setup({ mutate: ({ report }) => {
      report.groups[0]!.influence = [{
        id: "influence-callers", observedDependency: "Consumers import the exported value.",
        possibleConsequence: "Caller behavior may change.", recommendation: "Inspect consumers.",
        uncertainty: "Caller expectations are unknown.",
        references: report.groups[0]!.questions[0]!.references.map((reference) => ({
          ...reference, side: "base", evidenceId: "server-base-934", digest: digest(baseText),
        })),
      }];
    } });
    expectPlainFiles(expandDisclosure("Changed files (1)"));
    for (const [region, citation] of [
      ["Questions for Change the exported value", "src/value.ts:1–1 (final, observation)"],
      ["Influence for Change the exported value", "src/value.ts:1–1 (base, observation)"],
    ] as const) {
      const text = within(screen.getByRole("region", { name: region })).getByText(citation);
      expect(text.closest("a, button, [role='link'], [role='button']")).toBeNull();
      fireEvent.click(text);
    }
    expect(screen.queryByRole("button", { name: /Inspect captured source|Compare captured sides|Captured base|Captured final|Close source preview/ })).toBeNull();
    expect(screen.queryByRole("region", { name: "Captured source preview" })).toBeNull();
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.queryByText(baseText.trim())).toBeNull();
    expect(screen.queryByText(finalText.trim())).toBeNull();
    expect(getEvidence).not.toHaveBeenCalled();
    expect(slot.inspection.navigateCalls).toEqual([]);
  });

  it("preserves unavailable citations as readable text without source actions", async () => {
    const { slot, getEvidence } = await setup({ mutate: ({ report }) => {
      report.evidence = [];
    } });
    const citation = screen.getByText("src/value.ts:1–1 (final, observation)");
    expect(citation.closest("a, button, [role='link'], [role='button']")).toBeNull();
    expect(screen.getByText("Reference unavailable in this report")).toBeTruthy();
    fireEvent.click(citation);
    expectPlainFiles(expandDisclosure("Changed files (1)"));
    expect(screen.queryByRole("button", { name: /Inspect captured source/ })).toBeNull();
    expect(screen.queryByRole("region", { name: "Captured source preview" })).toBeNull();
    expect(getEvidence).not.toHaveBeenCalled();
    expect(slot.inspection.navigateCalls).toEqual([]);
  });

  it("omits report management controls without deleting the retained report", async () => {
    const { deleteReport } = await setup();
    expect(screen.getByRole("heading", { name: "Start Review" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Delete report" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Rerun full analysis" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Native Viewed availability" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Refresh Viewed availability" })).toBeNull();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(deleteReport).not.toHaveBeenCalled();
  });

  it("renders model strings as text, never trusted HTML", async () => {
    await setup({ mutate: ({ report }) => { report.groups[0]!.explanation = '<img src=x onerror="window.reviewInjected=true">'; } });
    expect(screen.getByText('<img src=x onerror="window.reviewInjected=true">')).toBeTruthy();
    expect(document.querySelector("img[src='x']")).toBeNull();
  });

  it("shows a deterministic empty report without invented groups", async () => {
    await setup({ mutate: ({ report, comparison }) => {
      comparison.capture.manifest.files = [];
      report.comparison.capture.capturedFileCount = 0;
      report.empty = true;
      report.groups = [];
      report.evidence = [];
      report.coverage = { ...report.coverage, collectedMetadataFiles: 0, suppliedTextFiles: 0, suppliedTextBytes: 0, analyzedPathIds: [], investigation: { completeness: "not_performed", additionalFilesRead: 0, additionalTextBytes: 0, elapsedMilliseconds: 0, limitsReached: [], unfinishedWork: [] } };
    } });
    await screen.findByRole("heading", { name: "Start Review" });
    expect(screen.getByText("Nothing requires review in this comparison")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Key to review" })).toBeNull();
  });
});
