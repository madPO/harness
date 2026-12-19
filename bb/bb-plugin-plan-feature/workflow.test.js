import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const stages = ["describe", "grill", "architecture", "tasks"];
const skills = {
  describe: "describe-feature",
  grill: "grill",
  architecture: "make-architect",
  tasks: "decompose-task",
};
const request = "Plan saved search alerts with explicit delivery consent.";
const content = {
  describe: "Saved search alerts require explicit delivery consent and a pause control.",
  grill: "Decision: paused alerts never deliver; consent is required before scheduling.",
  architecture: "Use the existing alert scheduler boundary and persist consent with the saved search.",
  tasks: "Implement consent persistence before scheduler integration; verify paused alerts never deliver.",
};
const destination = "specs/saved-search-alerts/specs.md";

function result(stage = "describe", overrides = {}) {
  return {
    status: "ready",
    content: content[stage],
    destination: stage === "describe" ? destination : "",
    questions: [],
    evidence: [`Evidence ${stage}: saved-search settings already support a pause control.`],
    ...overrides,
  };
}

function approval(stage, artifact) {
  return {
    stage,
    revision: artifact.revision,
    content: artifact.content,
    destination: artifact.destination,
    quote: `I approve the ${stage} artifact exactly as presented.`,
  };
}

function stateAt(stage = "describe", overrides = {}) {
  const artifacts = {};
  for (const previous of stages.slice(0, stages.indexOf(stage) + 1)) {
    artifacts[previous] = { revision: 1, ...result(previous) };
    if (previous !== stage) artifacts[previous].approval = approval(previous, artifacts[previous]);
  }
  return {
    version: 1,
    request,
    skillRoot: "omp/skills",
    stage,
    status: stage === "tasks" ? "complete" : "needs_approval",
    artifacts,
    ...overrides,
  };
}

function harness(...responses) {
  const workerResult = responses.length ? responses[0] : result();
  const source = readFileSync(new URL("./skills/plan-feature/workflow/plan-feature.js", import.meta.url), "utf8");
  const execute = new AsyncFunction(
    "args", "agent", "phase", "log",
    source.replace("export const meta", "const meta"),
  );
  const calls = [];
  return {
    calls,
    run: (args) => execute(args, async (prompt, options) => {
      calls.push({ prompt, options });
      return structuredClone(workerResult);
    }, () => {}, () => {}),
  };
}

function expectDispatch(calls, stage) {
  expect(calls).toHaveLength(1);
  expect(calls[0].prompt).toContain(`${skills[stage]}/SKILL.md`);
  const options = calls[0].options;
  expect(options.schema ?? options.outputSchema).toMatchObject({ type: "object" });
  expect(options.provider).toBeUndefined();
  expect(options.model).toBeUndefined();
  expect(options.reasoningLevel).toBeUndefined();
}

async function expectRejected(args) {
  const worker = harness();
  await expect(worker.run(args)).rejects.toThrow(Error);
  expect(worker.calls).toEqual([]);
}

function freezeDeep(value) {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freezeDeep(child);
    Object.freeze(value);
  }
  return value;
}

describe("plan-feature human-gated planning", () => {
  test("start dispatches only describe and returns an unapproved artifact", async () => {
    const worker = harness();
    const state = await worker.run({ request });
    expectDispatch(worker.calls, "describe");
    expect(state).toEqual(stateAt());
    expect(Object.keys(state.artifacts)).toEqual(["describe"]);
    expect(worker.calls[0].prompt).toContain(request);
  });

  test("start honors an explicitly supplied skill root", async () => {
    const worker = harness();
    const state = await worker.run({ action: "start", request, skillRoot: "planning/skills" });
    expect(state.skillRoot).toBe("planning/skills");
    expect(worker.calls[0].prompt).toContain("planning/skills/describe-feature/SKILL.md");
    expect(worker.calls).toHaveLength(1);
  });

  for (const skillRoot of [
    "/opt/Planning User/plan-feature/skills",
    "C:/Programs/Planning User/plan-feature/skills",
    "planning resources/canonical skills",
  ]) {
    test(`start references the exact skill and template under ${skillRoot}`, async () => {
      const worker = harness();
      const state = await worker.run({ request, skillRoot });
      expectDispatch(worker.calls, "describe");
      expect(state.skillRoot).toBe(skillRoot);
      expect(state.artifacts.describe.destination).toBe(destination);
      expect(worker.calls[0].prompt).toContain(`${skillRoot}/describe-feature/SKILL.md`);
      expect(worker.calls[0].prompt).toContain(`${skillRoot}/describe-feature/templates/spec-template.md`);
    });
  }

  for (const skillRoot of [
    "/opt/Planning User/plan-feature/skills",
    "C:/Programs/Planning User/plan-feature/skills",
  ]) {
    test(`every approval retains ${skillRoot} and references the next bundled stage`, async () => {
      let state = await harness().run({ request, skillRoot });
      for (const stage of stages.slice(1)) {
        const args = {
          action: "approve",
          state,
          skillRoot,
          approval: approval(state.stage, state.artifacts[state.stage]),
        };
        const snapshot = structuredClone(args);
        freezeDeep(args);
        const worker = harness(result(stage));
        state = await worker.run(args);
        expectDispatch(worker.calls, stage);
        expect(worker.calls[0].prompt).toContain(`${skillRoot}/${skills[stage]}/SKILL.md`);
        expect(state.skillRoot).toBe(skillRoot);
        expect(state.stage).toBe(stage);
        expect(args).toEqual(snapshot);
      }
      expect(state.status).toBe("complete");
    });

    for (const action of ["answer", "revise"]) {
      test(`${action} preserves ${skillRoot} and uses the selected stage's skill`, async () => {
        const state = stateAt("architecture", { skillRoot });
        if (action === "answer") {
          state.status = "needs_input";
          Object.assign(state.artifacts.architecture, {
            status: "needs_input",
            questions: ["Which boundary owns consent renewal?"],
          });
        }
        const target = action === "revise" ? "grill" : "architecture";
        const args = {
          action,
          state,
          feedback: "The existing consent boundary owns renewal.",
          ...(action === "revise" ? { targetStage: target } : {}),
        };
        const snapshot = structuredClone(args);
        freezeDeep(args);
        const worker = harness(result(target));
        const updated = await worker.run(args);
        expectDispatch(worker.calls, target);
        expect(worker.calls[0].prompt).toContain(`${skillRoot}/${skills[target]}/SKILL.md`);
        expect(updated.skillRoot).toBe(skillRoot);
        expect(updated.stage).toBe(target);
        expect(updated.artifacts[target].revision).toBe(2);
        expect(updated.artifacts.tasks).toBeUndefined();
        expect(args).toEqual(snapshot);
      });
    }

    for (const action of ["approve", "answer", "revise"]) {
      test(`${action} rejects replacing an immutable absolute skill root ${skillRoot}`, async () => {
        const state = stateAt("describe", { skillRoot });
        if (action === "answer") {
          state.status = "blocked";
          state.artifacts.describe.status = "blocked";
        }
        await expectRejected({
          action,
          state,
          skillRoot: "/different installed bundle/skills",
          ...(action === "approve"
            ? { approval: approval("describe", state.artifacts.describe) }
            : { feedback: "Use the same installed bundle." }),
        });
      });
    }

    test(`an absolute skill root never permits an absolute specification destination ${skillRoot}`, async () => {
      const worker = harness(result("describe", { destination: "/outside/specs/saved-search-alerts/specs.md" }));
      await expect(worker.run({ request, skillRoot })).rejects.toThrow(Error);
      expectDispatch(worker.calls, "describe");
    });
  }

  for (const [label, skillRoot] of [
    ["blank", " \t "],
    ["non-string", 42],
    ["relative traversal", "planning/../skills"],
    ["POSIX traversal", "/home/user/../skills"],
    ["drive traversal", "C:/Users/../skills"],
    ["relative backslashes", "planning\\skills"],
    ["drive backslashes", "C:\\Users\\user\\skills"],
    ["file URI", "file:///home/user/skills"],
    ["HTTP URI", "https://example.test/skills"],
    ["custom URI", "skills:canonical"],
    ["newline", "/home/user\n/skills"],
    ["null control", "/home/user\u0000/skills"],
    ["delete control", "/home/user\u007f/skills"],
    ["drive without slash", "C:"],
    ["drive-relative path", "C:skills"],
    ["incomplete drive root", "C:/"],
    ["empty path segment", "planning//skills"],
    ["dot segment", "/home/./skills"],
    ["network root", "//server/skills"],
  ]) {
    test(`rejects ${label} skill root before initial dispatch`, async () => {
      await expectRejected({ request, skillRoot });
    });

    test(`rejects ${label} skill root in continuation state before dispatch`, async () => {
      await expectRejected({
        action: "revise",
        state: stateAt("describe", { skillRoot }),
        feedback: "Clarify consent boundaries.",
      });
    });
  }

  test("exact approvals advance one stage at a time and tasks complete without implementation", async () => {
    let state = await harness().run({ request });
    for (const next of stages.slice(1)) {
      const previousStage = state.stage;
      const accepted = approval(previousStage, state.artifacts[previousStage]);
      const worker = harness(result(next));
      state = await worker.run({ action: "approve", state, approval: accepted });
      expectDispatch(worker.calls, next);
      expect(state.stage).toBe(next);
      expect(state.artifacts[previousStage].approval).toEqual(accepted);
      expect(state.artifacts[next]).toEqual({ revision: 1, ...result(next) });
      expect(state.status).toBe(next === "tasks" ? "complete" : "needs_approval");
      for (const prior of stages.slice(0, stages.indexOf(next))) {
        expect(worker.calls[0].prompt).toContain(content[prior]);
        expect(worker.calls[0].prompt).toContain(state.artifacts[prior].evidence[0]);
        expect(worker.calls[0].prompt).toContain(state.artifacts[prior].approval.quote);
      }
    }
    expect(Object.keys(state.artifacts)).toEqual(stages);
    await expectRejected({ action: "approve", state, approval: approval("tasks", state.artifacts.tasks) });
  });

  for (const [label, change] of [
    ["wrong stage", { stage: "grill" }],
    ["stale revision", { revision: 2 }],
    ["changed content", { content: "Approve only part of the specification." }],
    ["changed destination", { destination: "specs/another-feature/specs.md" }],
    ["empty quote", { quote: "" }],
    ["blank quote", { quote: "  \n " }],
  ]) {
    test(`rejects ${label} approval before dispatch`, async () => {
      const state = stateAt();
      await expectRejected({ action: "approve", state, approval: { ...approval("describe", state.artifacts.describe), ...change } });
    });
  }

  for (const status of ["needs_input", "blocked"]) {
    test(`${status} cannot be approved`, async () => {
      const state = stateAt();
      state.status = status;
      Object.assign(state.artifacts.describe, { status, questions: ["Which delivery channel has consent?"] });
      await expectRejected({ action: "approve", state, approval: approval("describe", state.artifacts.describe) });
    });

    test(`answer resumes ${status} at the same stage with all prior context`, async () => {
      const state = stateAt("architecture");
      state.status = status;
      Object.assign(state.artifacts.architecture, { status, questions: ["Does consent expire after a pause?"] });
      const feedback = "Keep consent across pauses; require renewed consent after an address change.";
      const worker = harness(result("architecture"));
      const updated = await worker.run({ action: "answer", state, feedback });
      expectDispatch(worker.calls, "architecture");
      expect(updated.stage).toBe("architecture");
      expect(updated.status).toBe("needs_approval");
      expect(updated.artifacts.architecture.revision).toBe(2);
      expect(updated.artifacts.tasks).toBeUndefined();
      expect(updated.artifacts.describe).toEqual(state.artifacts.describe);
      expect(updated.artifacts.grill).toEqual(state.artifacts.grill);
      for (const text of [request, feedback, ...Object.values(content).slice(0, 3), ...state.artifacts.architecture.questions]) {
        expect(worker.calls[0].prompt).toContain(text);
      }
      for (const artifact of Object.values(state.artifacts)) {
        expect(worker.calls[0].prompt).toContain(artifact.evidence[0]);
      }
    });
  }

  test("answer cannot bypass approval on a ready artifact", async () => {
    await expectRejected({ action: "answer", state: stateAt(), feedback: "Proceed to architecture." });
  });

  test("revising the current stage increments revision and clears its approval", async () => {
    const state = stateAt("grill");
    const feedback = "Challenge the consent renewal decision for changed delivery addresses.";
    const worker = harness(result("grill", { content: "Changed addresses require explicit renewed consent." }));
    const updated = await worker.run({ action: "revise", state, feedback });
    expectDispatch(worker.calls, "grill");
    expect(updated.artifacts.grill.revision).toBe(2);
    expect(updated.artifacts.grill.approval).toBeUndefined();
    expect(updated.artifacts.describe).toEqual(state.artifacts.describe);
    expect(updated.status).toBe("needs_approval");
    expect(worker.calls[0].prompt).toContain(feedback);
    expect(worker.calls[0].prompt).toContain(content.grill);
  });

  test("rewinding a completed plan discards every later artifact and stale approval", async () => {
    const state = stateAt("tasks");
    const worker = harness(result("describe", { content: "Alerts require per-channel consent and a pause control." }));
    const updated = await worker.run({ action: "revise", state, targetStage: "describe", feedback: "Require consent independently for each delivery channel." });
    expectDispatch(worker.calls, "describe");
    expect(updated.stage).toBe("describe");
    expect(updated.status).toBe("needs_approval");
    expect(Object.keys(updated.artifacts)).toEqual(["describe"]);
    expect(updated.artifacts.describe.revision).toBe(2);
    expect(updated.artifacts.describe.approval).toBeUndefined();
    await expectRejected({ action: "approve", state: updated, approval: state.artifacts.describe.approval });
  });

  for (const action of ["approve", "answer", "revise"]) {
    test(`${action} leaves caller-owned nested state unchanged`, async () => {
      const state = stateAt("grill");
      if (action === "answer") {
        state.status = "needs_input";
        Object.assign(state.artifacts.grill, { status: "needs_input", questions: ["Should email consent renew?"] });
      }
      const args = {
        action, state,
        ...(action === "approve"
          ? { approval: approval("grill", state.artifacts.grill) }
          : { feedback: "Renew consent when the email address changes." }),
      };
      const snapshot = structuredClone(args);
      freezeDeep(args);
      const worker = harness(result(action === "approve" ? "architecture" : "grill"));
      const updated = await worker.run(args);
      expect(args).toEqual(snapshot);
      expect(updated).not.toBe(state);
      expect(updated.artifacts).not.toBe(state.artifacts);
      expectDispatch(worker.calls, action === "approve" ? "architecture" : "grill");
    });
  }

  for (const [label, args] of [
    ["missing request", {}],
    ["blank request", { request: " \n " }],
    ["non-string request", { request: 42 }],
    ["start with existing state", { request, state: stateAt() }],
    ["missing resume state", { action: "approve" }],
    ["missing answer state", { action: "answer", feedback: "Email delivery requires renewed consent." }],
    ["missing revision state", { action: "revise", feedback: "Use per-channel consent." }],
    ["null resume state", { action: "revise", state: null, feedback: "Use per-channel consent." }],
    ["missing approval", { action: "approve", state: stateAt() }],
    ["unknown action", { action: "implement", state: stateAt() }],
    ["unsupported version", { action: "revise", feedback: "Change consent.", state: stateAt("describe", { version: 2 }) }],
    ["unknown stage", { action: "revise", feedback: "Change consent.", state: stateAt("describe", { stage: "implement" }) }],
    ["missing answer feedback", { action: "answer", state: stateAt() }],
    ["blank revision feedback", { action: "revise", state: stateAt(), feedback: "  " }],
    ["future revision target", { action: "revise", state: stateAt(), feedback: "Change scheduler.", targetStage: "architecture" }],
  ]) {
    test(`rejects ${label} before dispatch`, async () => { await expectRejected(args); });
  }

  for (const [label, mutate] of [
    ["missing prerequisite", (state) => { delete state.artifacts.describe; }],
    ["unapproved prerequisite", (state) => { delete state.artifacts.describe.approval; }],
    ["mismatched prerequisite approval", (state) => { state.artifacts.describe.approval.content = "Old specification"; }],
    ["skipped stage", (state) => { delete state.artifacts.grill; }],
    ["inconsistent state status", (state) => { state.status = "complete"; }],
    ["unexpected downstream artifact", (state) => { state.artifacts.tasks = { revision: 1, ...result("tasks") }; }],
    ["approved current stage without progression", (state) => { state.artifacts.architecture.approval = approval("architecture", state.artifacts.architecture); }],
    ["nonpositive revision", (state) => { state.artifacts.architecture.revision = 0; }],
    ["fractional revision", (state) => { state.artifacts.architecture.revision = 1.5; }],
    ["unknown artifact status", (state) => { state.artifacts.architecture.status = "approved"; }],
    ["ready artifact with questions", (state) => { state.artifacts.architecture.questions = ["Which channel?"]; }],
    ["unsafe prerequisite destination", (state) => {
      state.artifacts.describe.destination = "../outside/specs.md";
      state.artifacts.describe.approval.destination = "../outside/specs.md";
    }],
  ]) {
    test(`rejects state with ${label} before dispatch`, async () => {
      const state = stateAt("architecture");
      mutate(state);
      await expectRejected({ action: "revise", state, feedback: "Revise scheduling boundaries." });
    });
  }

  for (const [label, malformed] of [
    ["missing result", undefined],
    ["null result", null],
    ["text instead of structured result", "The specification is ready."],
    ["missing evidence", { status: "ready", content: content.describe, destination, questions: [] }],
    ["unknown status", result("describe", { status: "complete" })],
    ["blank content", result("describe", { content: " \n " })],
    ["ready with unresolved questions", result("describe", { questions: ["Which channel?"] })],
    ["needs_input without questions", result("describe", { status: "needs_input" })],
    ["non-array questions", result("describe", { questions: "Which channel?" })],
    ["non-string question", result("describe", { status: "needs_input", questions: [7] })],
    ["blank question", result("describe", { status: "needs_input", questions: ["  "] })],
    ["non-array evidence", result("describe", { evidence: "Settings already support pause." })],
    ["non-string evidence", result("describe", { evidence: [false] })],
  ]) {
    test(`rejects worker ${label} rather than returning a usable state`, async () => {
      const worker = harness(malformed);
      await expect(worker.run({ request })).rejects.toThrow(Error);
      expect(worker.calls).toHaveLength(1);
    });
  }

  for (const unsafe of [
    "../specs/saved-search-alerts/specs.md",
    "/specs/saved-search-alerts/specs.md",
    "specs/../saved-search-alerts/specs.md",
    "specs/Saved-Search/specs.md",
    "specs/saved_search/specs.md",
    "specs/saved-search-alerts/other.md",
    "specs/saved-search-alerts/nested/specs.md",
    "specs\\saved-search-alerts\\specs.md",
    "",
  ]) {
    test(`rejects unsafe ready specification destination ${JSON.stringify(unsafe)}`, async () => {
      const worker = harness(result("describe", { destination: unsafe }));
      await expect(worker.run({ request })).rejects.toThrow(Error);
      expect(worker.calls).toHaveLength(1);
    });
  }

  for (const safe of [destination, `./${destination}`]) {
    test(`retains approved relative specification destination ${safe}`, async () => {
      const worker = harness(result("describe", { destination: safe }));
      const state = await worker.run({ request });
      expect(state.artifacts.describe.destination).toBe(safe);
      expect(state.status).toBe("needs_approval");
      expectDispatch(worker.calls, "describe");
    });
  }

  for (const stage of stages.slice(1)) {
    test(`${stage} rejects a worker destination that could imply saving another artifact`, async () => {
      const previous = stages[stages.indexOf(stage) - 1];
      const state = stateAt(previous);
      const worker = harness(result(stage, { destination }));
      await expect(worker.run({ action: "approve", state, approval: approval(previous, state.artifacts[previous]) })).rejects.toThrow(Error);
      expectDispatch(worker.calls, stage);
    });
  }

  for (const status of ["needs_input", "blocked"]) {
    test(`preserves ${status} as a human-visible gate without downstream dispatch`, async () => {
      const questions = ["Which delivery channel has explicit consent?"];
      const worker = harness(result("describe", { status, questions }));
      const state = await worker.run({ request });
      expectDispatch(worker.calls, "describe");
      expect(state.status).toBe(status);
      expect(state.artifacts.describe.questions).toEqual(questions);
      expect(Object.keys(state.artifacts)).toEqual(["describe"]);
    });
  }
});
