import { z } from "zod";
import { UsageFailure, type UsageNotice, type UsageSnapshot, type UsageReportView } from "./contract";

const n = z.number().finite();
const timestamp = n.min(-8_640_000_000_000_000).max(8_640_000_000_000_000);
const strings = z.array(z.string());
const identityShape = {
  email: z.string().optional(), accountId: z.string().optional(), projectId: z.string().optional(),
  orgId: z.string().optional(), orgName: z.string().optional(),
};
const policySchema = z.object({
  priority: n, reservePct: n, reserveSource: z.enum(["global", "override"]), reclaimAbovePct: n.optional(),
  scopedExhausted: strings.optional(), state: z.enum(["unknown", "exhausted", "eligible", "inside-reserve"]), remainingPct: n.optional(),
});
const accountSchema = z.object({ provider: z.string().min(1), type: z.enum(["oauth", "api_key"]), ...identityShape,
  usageAuthRejected: n.optional(), policy: policySchema.optional(), status: z.string().optional(), blockedUntilMs: timestamp.optional() });
const creditSchema = z.object({
  title: z.string().optional(), program: z.string().optional(), remainingCount: n.optional(), usable: z.boolean().optional(),
  requiresLimit: z.boolean().optional(), clears: strings.optional(), blocking: strings.optional(),
  usedFractions: z.record(z.string(), n).optional(), grantedAt: z.string().optional(), expiresAt: z.string().optional(), status: z.string().optional(),
});
const resetCreditsSchema = z.object({
  availableCount: n, redeemableCount: n.optional(), eligible: z.boolean().optional(), reason: z.string().optional(),
  cooldownUntil: z.string().optional(), credits: z.array(creditSchema).optional(),
});
const limitSchema = z.object({
  id: z.string(), label: z.string(),
  scope: z.object({ provider: z.string(), accountId: z.string().optional(), projectId: z.string().optional(), orgId: z.string().optional(),
    modelId: z.string().optional(), tier: z.string().optional(), windowId: z.string().optional(), shared: z.boolean().optional(), sharedGroup: z.string().optional() }),
  window: z.object({ id: z.string(), label: z.string(), durationMs: n.optional(), resetsAt: timestamp.optional(), resetLabel: z.string().optional() }).optional(),
  amount: z.object({ unit: z.string(), used: n.optional(), limit: n.optional(), remaining: n.optional(), usedFraction: n.optional(), remainingFraction: n.optional() }),
  status: z.string().optional(), notes: strings.optional(),
});
const metadataSchema = z.preprocess(value => {
  const display: Record<string, string> = {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) return display;
  const metadata = value as Record<string, unknown>;
  for (const key of ["subscriptionPlan", "email", "accountId", "projectId", "orgId", "orgName"] as const) {
    if (typeof metadata[key] === "string") display[key] = metadata[key];
  }
  return display;
}, z.object({ subscriptionPlan: z.string().optional(), ...identityShape }));
const reportSchema = z.object({
  provider: z.string().min(1), fetchedAt: timestamp, limits: z.array(limitSchema), notes: strings.optional(),
  metadata: metadataSchema.optional(),
  policy: policySchema.optional(), resetCredits: resetCreditsSchema.optional(),
});
const payloadSchema = z.object({
  generatedAt: timestamp, reports: z.array(reportSchema), accountsWithoutUsage: z.array(accountSchema),
  disabledCredentials: z.array(z.object({ provider: z.string().min(1), type: z.enum(["oauth", "api_key"]), ...identityShape,
    cause: z.string(), disabledAtMs: timestamp.optional() })),
  orgPolicyRejectedAccounts: z.array(accountSchema).optional(),
  capacity: z.record(z.string(), z.array(z.object({ window: z.string(), meter: z.string().optional(), durationMs: n.optional(),
    accounts: n, usedAccounts: n, remainingAccounts: n }))),
});

function policyNotes(policy: z.infer<typeof policySchema> | undefined): string[] {
  if (!policy) return [];
  return [`Account policy: ${policy.state}; priority ${policy.priority}; reserve ${policy.reservePct}% (${policy.reserveSource})` +
    (policy.remainingPct === undefined ? "" : `; ${policy.remainingPct}% remaining`) +
    (policy.reclaimAbovePct === undefined ? "" : `; reclaim above ${policy.reclaimAbovePct}%`) +
    (policy.scopedExhausted?.length ? `; exhausted limits: ${policy.scopedExhausted.join(", ")}` : "")];
}
function resetNotes(reset: z.infer<typeof resetCreditsSchema> | undefined): string[] {
  if (!reset) return [];
  const notes = [`Banked resets: ${reset.availableCount}` + (reset.redeemableCount === undefined ? "" : `; redeemable: ${reset.redeemableCount}`) +
    (reset.eligible === undefined ? "" : `; eligible: ${reset.eligible ? "yes" : "no"}`) +
    (reset.reason ? `; ${reset.reason}` : "") + (reset.cooldownUntil ? `; cooldown until ${reset.cooldownUntil}` : "")];
  for (const credit of reset.credits ?? []) {
    notes.push([credit.title ?? "Reset credit", credit.program, credit.status,
      credit.remainingCount === undefined ? undefined : `remaining: ${credit.remainingCount}`,
      credit.usable === undefined ? undefined : `usable: ${credit.usable ? "yes" : "no"}`,
      credit.requiresLimit === undefined ? undefined : `requires exhausted limit: ${credit.requiresLimit ? "yes" : "no"}`,
      credit.grantedAt ? `granted: ${credit.grantedAt}` : undefined, credit.expiresAt ? `expires: ${credit.expiresAt}` : undefined,
      credit.clears?.length ? `resets: ${credit.clears.join(", ")}` : undefined,
      credit.blocking?.length ? `blocked by: ${credit.blocking.join(", ")}` : undefined,
      credit.usedFractions ? `used fractions: ${Object.entries(credit.usedFractions).map(([id, fraction]) => `${id}: ${fraction}`).join(", ")}` : undefined,
    ].filter(value => value !== undefined).join("; "));
  }
  return notes;
}
function normalizeReport(report: z.infer<typeof reportSchema>): UsageReportView {
  return {
    provider: report.provider, fetchedAt: report.fetchedAt,
    subscriptionPlan: report.metadata?.subscriptionPlan?.trim() || undefined,
    notes: [...(report.notes ?? []),
      ...(!report.limits.length && report.metadata
        ? Object.entries(report.metadata).filter(([key, value]) => key !== "subscriptionPlan" && value !== undefined)
          .map(([key, value]) => `${key}: ${value}`)
        : []),
      ...policyNotes(report.policy), ...resetNotes(report.resetCredits)],
    limits: report.limits.map(limit => {
      const { amount } = limit;
      let usedFraction = amount.usedFraction;
      if (usedFraction === undefined && amount.used !== undefined && amount.limit !== undefined && amount.limit > 0) usedFraction = amount.used / amount.limit;
      if (usedFraction === undefined && amount.unit === "percent" && amount.used !== undefined) usedFraction = amount.used / 100;
      if (usedFraction === undefined && amount.remainingFraction !== undefined) usedFraction = Math.max(0, 1 - amount.remainingFraction);
      if (usedFraction !== undefined && !Number.isFinite(usedFraction)) usedFraction = undefined;
      const scope: Record<string, string | boolean> = {};
      // Preserve explicit account metadata without forwarding arbitrary provider metadata.
      for (const key of ["email", "accountId", "projectId", "orgId", "orgName"] as const) {
        const value = report.metadata?.[key];
        if (value !== undefined) scope[key] = value;
      }
      for (const [key, value] of Object.entries(limit.scope)) if (value !== undefined) scope[key] = value;
      return { id: limit.id, label: limit.label, scope, unit: amount.unit,
        used: amount.used, limit: amount.limit, remaining: amount.remaining, usedFraction,
        status: limit.status, windowLabel: limit.window?.label,
        windowId: limit.window?.id, windowDurationMs: limit.window?.durationMs, resetsAt: limit.window?.resetsAt,
        resetLabel: limit.window?.resetLabel, notes: limit.notes ?? [] };
    }),
  };
}

/** Parse exactly one OMP v19.5.1 document. Empty reports remain a valid observation. */
export function parseUsage(stdout: string, collectedAt: number): UsageSnapshot {
  let value: unknown;
  try { value = JSON.parse(stdout); } catch { throw new UsageFailure("invalid_output", "OMP did not return one valid usage JSON document."); }
  const parsed = payloadSchema.safeParse(value);
  if (!parsed.success) throw new UsageFailure("invalid_output", "OMP returned an unsupported or malformed usage document.");
  const payload = parsed.data;
  const notices: UsageNotice[] = [];
  for (const [kind, accounts] of [["missing", payload.accountsWithoutUsage], ["disabled", payload.disabledCredentials],
    ["policy", payload.orgPolicyRejectedAccounts ?? []]] as const) {
    for (const account of accounts) {
      const label = [account.email ?? account.accountId ?? (account.type === "oauth" ? "OAuth account" : "API key"),
        account.email && account.accountId && account.email !== account.accountId ? account.accountId : undefined,
        account.orgName ?? account.orgId, account.projectId].filter(value => value !== undefined).join(" · ");
      const details: string[] = [];
      if ("cause" in account) {
        details.push(account.cause);
        if (account.disabledAtMs !== undefined) details.push(`Disabled at ${new Date(account.disabledAtMs).toISOString()}`);
      } else {
        if (account.usageAuthRejected !== undefined) details.push(`Usage authentication rejected (${account.usageAuthRejected}); sign in again to restore usage.`);
        if (account.status) details.push(account.status);
        if (account.blockedUntilMs !== undefined) details.push(`Blocked until ${new Date(account.blockedUntilMs).toISOString()}`);
        details.push(...policyNotes(account.policy));
      }
      notices.push({ kind, provider: account.provider, label, detail: details.length ? details.join("; ") : undefined });
    }
  }
  return { generatedAt: payload.generatedAt, collectedAt, reports: payload.reports.map(normalizeReport), notices,
    capacity: Object.entries(payload.capacity).flatMap(([provider, windows]) => windows.map(window => ({
      provider, window: window.meter ? `${window.window} · ${window.meter}` : window.window,
      accounts: window.accounts, usedAccounts: window.usedAccounts, remainingAccounts: window.remainingAccounts,
    }))) };
}
