import { describe, expect, it } from "vitest";
import { selectProvider, transformLauncher } from "./launcher";

const launcher = { id: "work", dialect: "omp", command: "nono", args: ["run", "--profile", "madpo", "--allow-cwd", "--", "omp", "acp"], env: {} };

describe("authoritative OMP provider selection", () => {
  it("matches the exact ACP id and explicit dialect, not labels or command substrings", () => {
    const agents = JSON.stringify([{ ...launcher, displayName: "Unrelated name" }, { ...launcher, id: "work-other", dialect: "fx" }]);
    expect(selectProvider("acp-work", agents)).toEqual({ eligible: true, agent: { ...launcher, displayName: "Unrelated name" } });
    expect(selectProvider("acp-work-other", agents).eligible).toBe(false);
    expect(selectProvider("work", agents).eligible).toBe(false);
    expect(selectProvider("acp-unknown", agents).eligible).toBe(false);
    expect(selectProvider("acp-work", JSON.stringify([{ ...launcher, dialect: undefined }])).eligible).toBe(false);
  });

  it("keeps built-in OMP and OMP overrides eligible even when execution is unsupported", () => {
    expect(selectProvider("acp-omp", "[]").eligible).toBe(true);
    expect(selectProvider("acp-omp", JSON.stringify([{ id: "omp", command: "sh", args: ["-c", "omp acp"] }])).eligible).toBe(true);
    expect(selectProvider("acp-work", JSON.stringify([{ id: "work", dialect: "omp" }])).eligible).toBe(true);
    expect(selectProvider("acp-omp", JSON.stringify([{ id: "omp", dialect: "fx", command: "omp" }])).eligible).toBe(false);
  });

  it.each([undefined, null, [], "not json", "{}", '[{"id":"bad id"}]', '[{"id":"work","dialect":4}]',
    JSON.stringify([launcher, launcher])])("rejects malformed or duplicate provider metadata: %j", config => {
    expect(() => selectProvider("acp-work", config)).toThrow();
  });
});

describe("explicit nono launcher transformation", () => {
  it("preserves executable, wrapper order, profile, environment and thread cwd without mutating configuration", () => {
    const input = { ...launcher, env: { EXAMPLE: "private-value" } };
    const before = structuredClone(input);
    expect(transformLauncher(input, "/thread/checkout")).toEqual({
      command: "nono", args: ["run", "--profile", "madpo", "--allow-cwd", "--silent", "--", "omp", "usage", "--json"],
      env: { EXAMPLE: "private-value" }, cwd: "/thread/checkout",
    });
    expect(input).toEqual(before);
  });

  it("supports distinct OMP launchers, changed profiles, repeated grants, absolute binaries and explicit cwd", () => {
    expect(transformLauncher({ ...launcher, command: "/usr/local/bin/nono", cwd: "/chosen/checkout",
      args: ["run", "--read", "/a", "--profile", "another", "--read", "/b", "--allow-cwd", "--", "/opt/omp/bin/omp", "acp"] }, "/thread")).toEqual({
      command: "/usr/local/bin/nono", cwd: "/chosen/checkout", env: {},
      args: ["run", "--read", "/a", "--profile", "another", "--read", "/b", "--allow-cwd", "--silent", "--", "/opt/omp/bin/omp", "usage", "--json"],
    });
  });

  it.each(["--silent", "-s"])("preserves an existing %s wrapper option without adding another", silent => {
    const input = { ...launcher, args: ["run", silent, "--read", "/a", "--profile", "quiet", "--", "omp", "acp"] };
    const before = structuredClone(input);
    expect(transformLauncher(input, "/thread")).toEqual({
      command: "nono", cwd: "/thread", env: {},
      args: ["run", silent, "--read", "/a", "--profile", "quiet", "--", "omp", "usage", "--json"],
    });
    expect(input).toEqual(before);
  });

  it("does not mistake option values containing silent flag text for wrapper options", () => {
    const input = { ...launcher, args: ["run", "--read", "/grants/--silent", "--profile", "contains-s", "--", "omp", "acp"] };
    expect(transformLauncher(input, "/thread").args).toEqual([
      "run", "--read", "/grants/--silent", "--profile", "contains-s", "--silent", "--", "omp", "usage", "--json",
    ]);
  });

  it.each([
    { command: "omp", args: ["acp"] },
    { command: "/bin/sh", args: ["-c", "nono run -- omp acp"] },
    { command: "./nono" },
    { command: "bin/nono" },
    { args: ["--profile", "x", "run", "--", "omp", "acp"] },
    { args: ["run", "--", "env", "omp", "acp"] },
    { args: ["run", "--", "./omp", "acp"] },
    { args: ["run", "--", "omp-other", "acp"] },
    { args: ["run", "--", "omp", "--profile", "x", "acp"] },
    { args: ["run", "--", "omp", "acp", "--foo"] },
    { args: ["run", "--", "omp", "usage"] },
    { args: ["run", "--profile", "--", "omp", "acp"] },
    { args: ["run", "--profile", "--silent", "--", "omp", "acp"] },
    { args: ["run", "--read", "-s", "--", "omp", "acp"] },
    { args: ["run", "--unknown", "--", "omp", "acp"] },
    { args: ["run", "--profile=x", "--", "omp", "acp"] },
    { args: ["run", "--detached", "--", "omp", "acp"] },
    { args: ["run", "--dry-run", "--", "omp", "acp"] },
    { args: ["run", "--profile", "one", "-p", "two", "--", "omp", "acp"] },
    { args: ["run", "--profile", "one", "--config", "/a.json", "--", "omp", "acp"] },
    { args: ["run", "--", "/bad\0path/omp", "acp"] },
    { args: ["run", "--", "omp", "acp", ";", "other"] },
    { args: ["run", "--profile", "bad\0value", "--", "omp", "acp"] },
    { cwd: "relative" }, { cwd: "" }, { cwd: "/bad\0cwd" }, { env: { BAD: 4 } }, { env: { "BAD=KEY": "x" } },
  ])("rejects unsupported or ambiguous launcher without fallback: %j", overrides => {
    expect(() => transformLauncher({ ...launcher, ...overrides }, "/thread")).toThrow();
  });

  it("rejects missing and malformed launcher fields and relative thread directories", () => {
    expect(() => transformLauncher(undefined, "/thread")).toThrow();
    expect(() => transformLauncher({ ...launcher, args: "run -- omp acp" }, "/thread")).toThrow();
    expect(() => transformLauncher(launcher, "relative")).toThrow();
    expect(() => transformLauncher({ ...launcher, env: { KEY: "bad\0value" } }, "/thread")).toThrow();
  });
});
