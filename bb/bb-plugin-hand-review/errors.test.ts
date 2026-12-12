import { describe, expect, it } from "vitest";
import { preparationErrorSchema, reviewErrorSchema } from "./contract";
import { formatErrorMessage } from "./errors";

describe("bounded error diagnostics", () => {
  it.each([
    [new Error("Provider disconnected"), "Provider disconnected"],
    ["  Provider disconnected  ", "Provider disconnected"],
    [{ code: "RPC_UNAVAILABLE", message: "Host disconnected", body: "private payload" }, "[RPC_UNAVAILABLE] Host disconnected"],
    [{ code: "RPC_UNAVAILABLE" }, "[RPC_UNAVAILABLE]"],
    [new Error(""), "No error details were provided."],
    ["  ", "No error details were provided."],
    [undefined, "No error details were provided."],
    [null, "No error details were provided."],
    [42, "No error details were provided."],
    [{ response: { body: "private payload" }, stack: "private stack" }, "No error details were provided."],
  ])("formats only useful message and code fields %#", (failure, detail) => {
    expect(formatErrorMessage("Review could not finish", failure)).toBe(`Review could not finish: ${detail}`);
  });

  it("includes nested causes without stacks or arbitrary payloads", () => {
    const failure = new Error("Dispatch failed", {
      cause: new Error("Provider unavailable", { cause: { code: "ECONNRESET", message: "Connection reset", body: "private payload" } }),
    });
    expect(formatErrorMessage("Review could not finish", failure)).toBe(
      "Review could not finish: Dispatch failed; caused by: Provider unavailable; caused by: [ECONNRESET] Connection reset",
    );
    expect(formatErrorMessage("Review could not finish", new Error("", { cause: "Underlying transport failure" })))
      .toBe("Review could not finish: Underlying transport failure");
  });

  it("terminates cyclic cause chains without repeating diagnostics", () => {
    const failure = new Error("Dispatch failed");
    const cause = new Error("Connection reset", { cause: failure });
    failure.cause = cause;
    expect(formatErrorMessage("Review could not finish", failure))
      .toBe("Review could not finish: Dispatch failed; caused by: Connection reset");
  });

  it("bounds cause traversal even when every cause is distinct", () => {
    let failure = new Error("Unreachable deepest detail");
    for (let index = 0; index < 100; index++) failure = new Error("Transport failed", { cause: failure });
    const message = formatErrorMessage("Review could not finish", failure);
    expect(message).toContain("Transport failed");
    expect(message).not.toContain("Unreachable deepest detail");
    expect(Buffer.byteLength(message, "utf8")).toBeLessThanOrEqual(1024);
  });

  it("bounds the complete contextual message without splitting Unicode code points", () => {
    const context = "Review could not finish";
    const message = formatErrorMessage(context, new Error("🧪漢é".repeat(500)));
    expect(message.startsWith(`${context}: 🧪漢é`)).toBe(true);
    expect(message.endsWith("…")).toBe(true);
    expect(Buffer.byteLength(message, "utf8")).toBeLessThanOrEqual(1024);
    expect(Buffer.from(message, "utf8").toString("utf8")).toBe(message);
    expect(message).not.toContain("�");
    expect(reviewErrorSchema.parse({ schemaVersion: 1, code: "analysis_failed", message, retryable: true }).message).toBe(message);
    expect(preparationErrorSchema.parse({ schemaVersion: 1, code: "configuration_unavailable", message, retryable: true }).message).toBe(message);
  });

  it("preserves diagnostics exactly at the message byte limit", () => {
    const context = "Review could not finish";
    const detail = "a".repeat(1024 - Buffer.byteLength(`${context}: `, "utf8"));
    expect(formatErrorMessage(context, detail)).toBe(`${context}: ${detail}`);
  });
});
