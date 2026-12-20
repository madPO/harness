import { describe, expect, it } from "vitest";
import { parseUsage } from "./usage";

const empty = { generatedAt: 1_700_000_000_000, reports: [], accountsWithoutUsage: [], disabledCredentials: [], capacity: {} };
const limit = { id: "primary", label: "Five hour", scope: { provider: "anthropic", accountId: "one", shared: true },
  amount: { unit: "tokens", used: 125, limit: 100, remaining: -25 },
  window: { id: "5h", label: "5 hours", resetsAt: 1_700_001_000_000, resetLabel: "regenerates" },
  status: "exhausted", notes: ["Overage requests: 25"] };
const report = { provider: "anthropic", fetchedAt: 1_699_999_000_000, limits: [limit], notes: ["Cached observation"],
  metadata: { subscriptionPlan: " Max 20x ", email: "one@example.test", accountId: "one", orgId: "org", secret: "drop-me" }, raw: { token: "drop-me" } };

describe("pinned OMP usage document normalization", () => {
  it("preserves separate accounts, scope, units, overage, report times and millisecond reset fields", () => {
    const result = parseUsage(JSON.stringify({ ...empty, reports: [report, { ...report, metadata: {}, limits: [{ ...limit, scope: { ...limit.scope, accountId: "two" } }] }] }), 1_700_000_500_000);
    expect(result.generatedAt).toBe(empty.generatedAt);
    expect(result.collectedAt).toBe(1_700_000_500_000);
    expect(result.reports).toHaveLength(2);
    expect(result.reports[0]).toMatchObject({ provider: "anthropic", fetchedAt: report.fetchedAt, subscriptionPlan: "Max 20x", notes: ["Cached observation"] });
    expect(result.reports[0]!.limits[0]).toEqual({
      id: "primary", label: "Five hour", scope: { provider: "anthropic", accountId: "one", shared: true, email: "one@example.test", orgId: "org" },
      unit: "tokens", used: 125, limit: 100, remaining: -25, usedFraction: 1.25, status: "exhausted",
      windowLabel: "5 hours", windowId: "5h", windowDurationMs: undefined,
      resetsAt: limit.window.resetsAt, resetLabel: "regenerates", notes: ["Overage requests: 25"],
    });
    expect(result.reports[1]!.limits[0]!.scope.accountId).toBe("two");
    expect(JSON.stringify(result)).not.toContain("drop-me");
    expect(result.reports[1]!.limits[0]!.scope.email).toBeUndefined();
  });

  it.each([
    { id: "5h", durationMs: 18_000_000 },
    { id: "7d", durationMs: 604_800_000 },
  ])("preserves structured window fields without label or scope inference: %j", window => {
    const result = parseUsage(JSON.stringify({ ...empty, reports: [{ ...report, limits: [{
      ...limit, scope: { ...limit.scope, windowId: "different-scope-window" },
      window: { ...window, label: "Provider window" },
    }] }] }), 2);
    expect(result.reports[0]!.limits[0]).toMatchObject({
      windowId: window.id, windowDurationMs: window.durationMs, windowLabel: "Provider window",
      scope: { windowId: "different-scope-window", accountId: "one" },
    });
  });

  it.each([
    { window: { id: "custom", label: "5 hours" }, windowId: "custom", windowLabel: "5 hours" },
    { window: undefined, windowId: undefined, windowLabel: undefined },
  ])("does not invent window metadata when duration or window is absent: %j", ({ window, windowId, windowLabel }) => {
    const result = parseUsage(JSON.stringify({ ...empty, reports: [{ ...report, limits: [{
      ...limit, label: "7d", scope: { ...limit.scope, windowId: "5h" }, window,
    }] }] }), 2);
    const normalized = result.reports[0]!.limits[0]!;
    expect(normalized.windowId).toBe(windowId);
    expect(normalized.windowLabel).toBe(windowLabel);
    expect(normalized.windowDurationMs).toBeUndefined();
    expect(normalized.scope.windowId).toBe("5h");
    const serialized = JSON.parse(JSON.stringify(normalized));
    expect(serialized).not.toHaveProperty("windowDurationMs");
    if (window === undefined) expect(serialized).not.toHaveProperty("windowId");
  });

  it.each([
    { metadata: null, plan: undefined, email: undefined },
    { metadata: { subscriptionPlan: 42, email: 7, accountId: 99, projectId: null, orgId: false,
      orgName: { secret: "drop-nested-secret" }, secret: "drop-unknown-secret" }, plan: undefined, email: undefined },
    { metadata: { subscriptionPlan: " Pro ", email: "known@example.test", accountId: 99,
      secret: "drop-unknown-secret", arbitrary: { token: "drop-nested-secret" } }, plan: "Pro", email: "known@example.test" },
  ])("ignores invalid and arbitrary metadata without discarding valid quota: %j", ({ metadata, plan, email }) => {
    const result = parseUsage(JSON.stringify({ ...empty, reports: [{ ...report, metadata }] }), 2);
    const normalized = result.reports[0]!;
    expect(normalized.subscriptionPlan).toBe(plan);
    expect(normalized.limits[0]).toMatchObject({ used: 125, limit: 100, remaining: -25, usedFraction: 1.25,
      scope: { provider: "anthropic", accountId: "one", shared: true } });
    expect(normalized.limits[0]!.scope.email).toBe(email);
    expect(normalized.limits[0]!.scope.projectId).toBeUndefined();
    expect(normalized.limits[0]!.scope.orgId).toBeUndefined();
    expect(normalized.limits[0]!.scope.orgName).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain("drop-unknown-secret");
    expect(JSON.stringify(result)).not.toContain("drop-nested-secret");
    expect(JSON.stringify(result)).not.toContain('"accountId":99');
  });

  it("preserves unknown amounts and doesn't invent identities or measured quota", () => {
    const result = parseUsage(JSON.stringify({ ...empty, reports: [{ provider: "custom", fetchedAt: 1, limits: [
      { id: "unknown", label: "Custom", scope: { provider: "custom" }, amount: { unit: "unknown" }, status: "unknown" },
    ] }] }), 2);
    expect(result.reports[0]!.limits[0]).toMatchObject({ scope: { provider: "custom" }, unit: "unknown", status: "unknown", notes: [] });
    expect(result.reports[0]!.limits[0]!.used).toBeUndefined();
    expect(result.reports[0]!.limits[0]!.usedFraction).toBeUndefined();
    expect(result.reports[0]!.limits[0]!.remaining).toBeUndefined();
    expect(result.reports[0]!.limits[0]!.scope.accountId).toBeUndefined();
  });

  it.each([
    [{ unit: "tokens", used: 200, limit: 100, usedFraction: 1.5 }, 1.5],
    [{ unit: "tokens", used: 200, limit: 100 }, 2],
    [{ unit: "percent", used: 120 }, 1.2],
    [{ unit: "tokens", remainingFraction: 0.4 }, 0.6],
    [{ unit: "tokens", remainingFraction: -0.5 }, 1.5],
    [{ unit: "tokens", used: 1, limit: 0 }, undefined],
  ])("uses OMP fraction precedence without clamping overage: %j", (amount, expected) => {
    const result = parseUsage(JSON.stringify({ ...empty, reports: [{ ...report, limits: [{ ...limit, amount }] }] }), 1);
    expect(result.reports[0]!.limits[0]!.usedFraction).toBe(expected);
  });

  it("separates missing, disabled and policy-rejected accounts from measured reports", () => {
    const result = parseUsage(JSON.stringify({ ...empty,
      accountsWithoutUsage: [{ provider: "anthropic", type: "oauth", email: "missing@example.test", orgName: "Workspace", usageAuthRejected: 401 }],
      disabledCredentials: [{ provider: "anthropic", type: "oauth", accountId: "disabled", cause: "Grant expired", disabledAtMs: 1_700_000_000_000 }],
      orgPolicyRejectedAccounts: [{ provider: "anthropic", type: "oauth", accountId: "policy", status: "rejected by org policy", eligible: false, blockedUntilMs: 1_700_000_001_000 }],
    }), 2);
    expect(result.reports).toEqual([]);
    expect(result.notices.map(row => row.kind)).toEqual(["missing", "disabled", "policy"]);
    expect(result.notices[0]).toMatchObject({ provider: "anthropic", label: "missing@example.test · Workspace", detail: expect.stringContaining("401") });
    expect(result.notices[1]!.detail).toContain("Grant expired");
    expect(result.notices[2]!.detail).toContain("rejected by org policy");
  });

  it("preserves capacity meter distinctions and policy/reset-credit display fields without arbitrary metadata", () => {
    const result = parseUsage(JSON.stringify({ ...empty, reports: [{ ...report,
      policy: { priority: 2, reservePct: 10, reserveSource: "override", state: "inside-reserve", remainingPct: 5, reclaimAbovePct: 60, scopedExhausted: ["spark"] },
      resetCredits: { availableCount: 3, redeemableCount: 1, eligible: true, reason: "Available", cooldownUntil: "2030-01-01",
        credits: [{ title: "Banked", program: "Cedar", remainingCount: 2, usable: false, requiresLimit: true, clears: ["5h"], blocking: ["weekly"],
          usedFractions: { weekly: 0.5 }, grantedAt: "2029-01-01", expiresAt: "2031-01-01", status: "available", token: "drop-credit-raw" }] },
    }], capacity: { "openai-codex": [
      { window: "5h", meter: "chat", accounts: 2, usedAccounts: 1.4, remainingAccounts: 0.6 },
      { window: "5h", meter: "spark", accounts: 1, usedAccounts: 0.2, remainingAccounts: 0.8 },
    ] } }), 2);
    expect(result.capacity).toEqual([
      { provider: "openai-codex", window: "5h · chat", accounts: 2, usedAccounts: 1.4, remainingAccounts: 0.6 },
      { provider: "openai-codex", window: "5h · spark", accounts: 1, usedAccounts: 0.2, remainingAccounts: 0.8 },
    ]);
    const notes = result.reports[0]!.notes.join(" ");
    expect(notes).toContain("Account policy: inside-reserve");
    expect(notes).toContain("reserve 10% (override)");
    expect(notes).toContain("reclaim above 60%");
    expect(notes).toContain("Banked resets: 3; redeemable: 1");
    expect(notes).toContain("expires: 2031-01-01");
    expect(notes).toContain("used fractions: weekly: 0.5");
    expect(JSON.stringify(result)).not.toContain("drop-credit-raw");
  });

  it("preserves stale partial reports and identities when a report contains no limits", () => {
    const result = parseUsage(JSON.stringify({ ...empty,
      reports: [{ ...report, limits: [], metadata: { email: "known@example.test", accountId: "known" } }],
      accountsWithoutUsage: [{ provider: "anthropic", type: "oauth", accountId: "missing" }],
    }), empty.generatedAt + 1_000);
    expect(result.reports[0]!.fetchedAt).toBe(report.fetchedAt);
    expect(result.reports[0]!.notes).toEqual(["Cached observation", "email: known@example.test", "accountId: known"]);
    expect(result.notices).toEqual([{ kind: "missing", provider: "anthropic", label: "missing", detail: undefined }]);
  });

  it("accepts a complete empty document and optional omitted policy rows", () => {
    expect(parseUsage(` \n${JSON.stringify(empty)}\n`, 2)).toEqual({
      generatedAt: empty.generatedAt, reports: [], capacity: [], notices: [], collectedAt: 2,
    });
  });

  it.each(["", "log\n{}", "{}\n{}", "null", "[]", "{}", JSON.stringify({ ...empty, reports: null }),
    JSON.stringify({ ...empty, generatedAt: "now" }), JSON.stringify({ ...empty, reports: [{}] }),
    JSON.stringify({ ...empty, accountsWithoutUsage: [{}] }), JSON.stringify({ ...empty, disabledCredentials: [{}] }),
    JSON.stringify({ ...empty, capacity: [] }), JSON.stringify({ ...empty, reports: [{ ...report, fetchedAt: 1e100 }] }),
    JSON.stringify({ ...empty, orgPolicyRejectedAccounts: [{ provider: "x", type: "oauth", blockedUntilMs: 1e100 }] }),
    '{"generatedAt":1,"reports":[],"accountsWithoutUsage":[],"disabledCredentials":[],"capacity":{},"ignored":NaN}',
  ])("rejects malformed or mixed output: %s", text => {
    expect(() => parseUsage(text, 1)).toThrow();
  });
});
