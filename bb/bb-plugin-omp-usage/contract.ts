import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const number = z.number().finite();
const text = z.string();
export const usageLimitSchema = z.object({
  id: text, label: text, scope: z.record(text, z.union([text, z.boolean()])), unit: text,
  used: number.optional(), limit: number.optional(), remaining: number.optional(),
  usedFraction: number.optional(), status: text.optional(), windowLabel: text.optional(),
  windowId: text.optional(), windowDurationMs: number.optional(),
  resetsAt: number.optional(), resetLabel: text.optional(), notes: z.array(text),
}).strict();
export const usageReportSchema = z.object({
  provider: text, fetchedAt: number, subscriptionPlan: text.optional(), notes: z.array(text),
  limits: z.array(usageLimitSchema),
}).strict();
export const usageNoticeSchema = z.object({
  kind: z.enum(["missing", "disabled", "policy"]), provider: text, label: text, detail: text.optional(),
}).strict();
export const capacitySchema = z.object({
  provider: text, window: text, accounts: number.optional(), usedAccounts: number.optional(), remainingAccounts: number.optional(),
}).strict();
export const usageSnapshotSchema = z.object({
  generatedAt: number, collectedAt: number, reports: z.array(usageReportSchema),
  notices: z.array(usageNoticeSchema), capacity: z.array(capacitySchema),
}).strict();
export const collectionResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ok"), value: usageSnapshotSchema }).strict(),
  z.object({ status: z.literal("error"), error: z.object({ code: text, message: text }).strict() }).strict(),
]);
const threadInput = z.object({ threadId: text.min(1) }).strict();
export const rpcContract = defineRpcContract({
  availability: { input: threadInput, output: z.object({ eligible: z.boolean(), reason: text.optional() }).strict() },
  collect: { input: threadInput, output: collectionResultSchema },
});
export const launcherSchema = z.object({
  command: text.min(1), args: z.array(text), cwd: text.min(1), env: z.record(text, text),
}).strict();
export const hostContract = defineRpcContract({
  collect: { input: launcherSchema, output: collectionResultSchema },
});
export type UsageLimitView = z.infer<typeof usageLimitSchema>;
export type UsageReportView = z.infer<typeof usageReportSchema>;
export type UsageNotice = z.infer<typeof usageNoticeSchema>;
export type CapacityView = z.infer<typeof capacitySchema>;
export type UsageSnapshot = z.infer<typeof usageSnapshotSchema>;
export type CollectionResult = z.infer<typeof collectionResultSchema>;
export type UsageLauncher = z.infer<typeof launcherSchema>;

export class UsageFailure extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}
export function collectionFailure(error: unknown): CollectionResult {
  return { status: "error", error: error instanceof UsageFailure
    ? { code: error.code, message: error.message }
    : { code: "collection_failed", message: "Usage collection failed. Check the owning host and launcher configuration." } };
}
