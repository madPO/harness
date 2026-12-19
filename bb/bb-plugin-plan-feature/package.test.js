import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { experimental_scanPublicSdkOnly } from "@get-bb/plugin-sdk/testing";
import { execFileSync } from "node:child_process";
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = fileURLToPath(new URL(".", import.meta.url));
const coordinatorRoot = "skills/plan-feature";
const requiredResources = [
  `${coordinatorRoot}/SKILL.md`,
  `${coordinatorRoot}/workflow/plan-feature.js`,
  `${coordinatorRoot}/skills/describe-feature/SKILL.md`,
  `${coordinatorRoot}/skills/describe-feature/templates/spec-template.md`,
  `${coordinatorRoot}/skills/grill/SKILL.md`,
  `${coordinatorRoot}/skills/make-architect/SKILL.md`,
  `${coordinatorRoot}/skills/decompose-task/SKILL.md`,
];
let sandbox;
let portableRoot;
let inventory;

async function ordinaryFile(root, path) {
  expect(isAbsolute(path)).toBe(false);
  expect(relative(root, resolve(root, path)).split(/[\\/]/)).not.toContain("..");
  let current = root;
  for (const segment of path.split("/")) {
    current = join(current, segment);
    expect((await lstat(current)).isSymbolicLink(), path).toBe(false);
  }
  expect((await lstat(current)).isFile(), path).toBe(true);
}

beforeAll(async () => {
  sandbox = await mkdtemp(join(tmpdir(), "bb-plan-feature-package-"));
  portableRoot = join(sandbox, "Published Package With Spaces");
  await mkdir(portableRoot);
  // Use npm's real publish inventory, not a second approximation of the files allowlist.
  const output = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    cwd: packageRoot,
    encoding: "utf8",
    timeout: 15_000,
    maxBuffer: 2 * 1024 * 1024,
  });
  const [packed] = JSON.parse(output);
  inventory = packed.files.map(({ path }) => path).sort();
  for (const path of inventory) {
    await ordinaryFile(packageRoot, path);
    const target = join(portableRoot, path);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(join(packageRoot, path), target);
  }
}, 20_000);

afterAll(async () => {
  if (sandbox) await rm(sandbox, { recursive: true, force: true });
});

describe("self-contained public package", () => {
  test("ships the complete planning bundle and built backend as ordinary publishable files", async () => {
    for (const path of [
      "package.json", "server.ts", "README.md", "PLUGIN_OVERVIEW.md",
      "dist/server.js", "dist/server.meta.json", ...requiredResources,
    ]) {
      expect(inventory).toContain(path);
      await ordinaryFile(portableRoot, path);
      expect((await readFile(join(portableRoot, path))).byteLength, path).toBeGreaterThan(0);
    }
    expect(inventory.filter((path) => /(?:^|\/)(?:node_modules|tests?|omp|\.bb)(?:\/|$)|\.test\.|(?:^|\/)vitest\.config\./.test(path))).toEqual([]);
    const manifest = JSON.parse(await readFile(join(portableRoot, "package.json"), "utf8"));
    expect(manifest.name).toBe("bb-plugin-plan-feature");
    expect(manifest.private).not.toBe(true);
    expect(manifest.bb.server).toBe("./server.ts");
    expect(manifest.bb.skills).toEqual(["skills"]);
    for (const surface of ["app", "host"]) expect(manifest.bb[surface]).toBeUndefined();
    for (const hook of ["preinstall", "install", "postinstall", "prepare", "prepack"])
      expect(manifest.scripts?.[hook]).toBeUndefined();
    const metadata = JSON.parse(await readFile(join(portableRoot, "dist/server.meta.json"), "utf8"));
    expect(metadata).toMatchObject({ pluginId: "plan-feature", pluginVersion: manifest.version });
    expect(Number.isInteger(metadata.sdkMajor)).toBe(true);
    for (const name of ["plan-feature", "describe-feature", "grill", "make-architect", "decompose-task"]) {
      const path = name === "plan-feature"
        ? `${coordinatorRoot}/SKILL.md`
        : `${coordinatorRoot}/skills/${name}/SKILL.md`;
      const skill = await readFile(join(portableRoot, path), "utf8");
      const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(skill)?.[1];
      expect(frontmatter?.match(/^name:\s*(.+)$/m)?.[1]?.trim(), path).toBe(name);
    }
  });

  test("uses public SDK imports and package-local source only", () => {
    const scan = experimental_scanPublicSdkOnly(packageRoot, { allow: [/^vitest(?:\/.*)?$/] });
    expect(scan.violations).toEqual([]);
    expect(scan.privateDependencies).toEqual([]);
  });

  test("runs all human gates and rewinds from the publish inventory in an unrelated empty project", async () => {
    const project = join(sandbox, "Unrelated Empty Project");
    await mkdir(project);
    const script = `
      import assert from "node:assert/strict";
      import { readFileSync, readdirSync } from "node:fs";
      import { isAbsolute, join } from "node:path";
      import { pathToFileURL } from "node:url";
      const root = ${JSON.stringify(portableRoot)};
      const backend = await import(pathToFileURL(join(root, "dist/server.js")).href);
      assert.equal(typeof backend.default, "function");
      const skillRoot = join(root, "skills/plan-feature/skills").replaceAll("\\\\", "/");
      assert.ok(isAbsolute(skillRoot));
      const source = readFileSync(join(root, "skills/plan-feature/workflow/plan-feature.js"), "utf8");
      const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
      const execute = new AsyncFunction("args", "agent", "phase", "log", source.replace("export const meta", "const meta"));
      const stages = ["describe", "grill", "architecture", "tasks"];
      const skills = ["describe-feature", "grill", "make-architect", "decompose-task"];
      const calls = [];
      let nextResult;
      const agent = async (prompt, options) => {
        const stage = /^You are a read-only planning worker for stage ([a-z]+)\\./.exec(prompt)?.[1];
        const index = stages.indexOf(stage);
        assert.ok(index >= 0);
        const skill = skillRoot + "/" + skills[index] + "/SKILL.md";
        assert.ok(prompt.includes(skill));
        assert.ok(readFileSync(skill, "utf8").trim());
        if (stage === "describe") {
          const template = skillRoot + "/describe-feature/templates/spec-template.md";
          assert.ok(prompt.includes(template));
          assert.ok(readFileSync(template, "utf8").trim());
        }
        assert.equal(options.schema.type, "object");
        assert.deepEqual(options.schema.required, ["status", "content", "destination", "questions", "evidence"]);
        assert.equal(options.provider, undefined);
        assert.equal(options.model, undefined);
        assert.equal(options.reasoningLevel, undefined);
        calls.push({ stage, prompt });
        return structuredClone(nextResult);
      };
      const artifact = (stage, overrides = {}) => ({
        status: "ready", content: "Consent controls " + stage,
        destination: stage === "describe" ? "specs/alerts/specs.md" : "",
        questions: [], evidence: ["Read the packaged " + stage + " methodology"], ...overrides,
      });
      const approval = (state) => ({
        stage: state.stage, revision: state.artifacts[state.stage].revision,
        content: state.artifacts[state.stage].content,
        destination: state.artifacts[state.stage].destination,
        quote: "I approve this exact artifact and destination.",
      });
      const invoke = async (args, response) => {
        nextResult = response;
        const count = calls.length;
        const snapshot = structuredClone(args);
        const state = await execute(args, agent, () => {}, () => {});
        assert.equal(calls.length, count + 1);
        assert.deepEqual(args, snapshot);
        assert.equal(state.skillRoot, skillRoot);
        return state;
      };
      const rejected = async (args) => {
        const count = calls.length;
        await assert.rejects(execute(args, agent, () => {}, () => {}));
        assert.equal(calls.length, count);
      };
      let state = await invoke({ request: "Plan consent-based alerts", skillRoot }, artifact("describe", {
        status: "needs_input", questions: ["Which channel has consent?"],
      }));
      assert.equal(state.status, "needs_input");
      assert.deepEqual(Object.keys(state.artifacts), ["describe"]);
      await rejected({ action: "approve", state, approval: approval(state) });
      state = await invoke({ action: "answer", state, feedback: "Email requires explicit consent." }, artifact("describe"));
      assert.equal(state.status, "needs_approval");
      assert.equal(state.artifacts.describe.revision, 2);
      await rejected({ action: "approve", state, approval: { ...approval(state), revision: 1 } });
      await rejected({ action: "approve", state, approval: { ...approval(state), destination: "specs/wrong/specs.md" } });
      await rejected({ action: "answer", state, feedback: "Skip approval." });
      for (const stage of stages.slice(1)) {
        const previous = structuredClone(state);
        const accepted = approval(state);
        state = await invoke({ action: "approve", state, approval: accepted }, artifact(stage));
        assert.equal(state.stage, stage);
        assert.equal(state.status, stage === "tasks" ? "complete" : "needs_approval");
        assert.deepEqual(state.artifacts[previous.stage].approval, accepted);
        for (const previousArtifact of Object.values(previous.artifacts)) {
          assert.ok(calls.at(-1).prompt.includes(previousArtifact.content));
        }
      }
      assert.deepEqual(Object.keys(state.artifacts), stages);
      await rejected({ action: "approve", state, approval: approval(state) });
      const staleApproval = state.artifacts.describe.approval;
      state = await invoke({ action: "revise", state, targetStage: "describe", feedback: "Require consent per channel." }, artifact("describe", {
        status: "blocked", content: "Channel ownership needs a human decision.", questions: ["Who owns consent?"],
      }));
      assert.equal(state.status, "blocked");
      assert.deepEqual(Object.keys(state.artifacts), ["describe"]);
      assert.equal(state.artifacts.describe.revision, 3);
      assert.equal(state.artifacts.describe.approval, undefined);
      await rejected({ action: "approve", state, approval: staleApproval });
      state = await invoke({ action: "answer", state, feedback: "Account settings own channel consent." }, artifact("describe"));
      assert.equal(state.status, "needs_approval");
      assert.equal(state.artifacts.describe.revision, 4);
      await rejected({ action: "approve", state, approval: staleApproval });
      assert.deepEqual(readdirSync(process.cwd()), []);
      console.log(JSON.stringify({ status: state.status, stage: state.stage, calls: calls.map(({ stage }) => stage) }));
    `;
    const output = execFileSync(process.execPath, ["--input-type=module", "--eval", script], {
      cwd: project,
      encoding: "utf8",
      timeout: 5_000,
      maxBuffer: 1024 * 1024,
    });
    expect(JSON.parse(output)).toEqual({
      status: "needs_approval",
      stage: "describe",
      calls: ["describe", "describe", "grill", "architecture", "tasks", "describe", "describe"],
    });
    expect(await readdir(project)).toEqual([]);
  });
});
