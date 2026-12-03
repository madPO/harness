import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseStatus, groupsOf, fileTree, treeRows, commitArgs, displayPath, parsePrevious, unifiedFiles } from "../herdr/mods/madpo-changes/model.js";
import { readSnapshot, readPrevious, readPreview, perform, type Exec } from "../herdr/mods/madpo-changes/git.js";
import { ChangesController } from "../herdr/mods/madpo-changes/controller.js";
import { resolveContext } from "../herdr/mods/madpo-changes/context.js";
import { parsePreview, PREVIEW_LIMITS, wideChanges } from "../herdr/mods/madpo-changes/preview.js";
import type { Location } from "../herdr/mods/madpo-changes/model.js";

const roots: string[] = [];
const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };
function git(cwd: string, ...argv: string[]) {
  const result = Bun.spawnSync(["git", ...argv], { cwd, env });
  return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}
const exec = async (program: string, argv: string[], options: { cwd: string; on?: string | null }) => {
  if (program !== "git" || options.on) throw new Error("Tests only execute local Git");
  return git(options.cwd, ...argv);
};
function must(cwd: string, ...args: string[]) {
  const result = git(cwd, ...args);
  if (result.code) throw new Error(result.stderr);
  return result.stdout;
}
function repo(initial = true) {
  const root = mkdtempSync(join(tmpdir(), "herdr-changes-")); roots.push(root);
  must(root, "init", "-b", "main");
  must(root, "config", "user.name", "Changes test"); must(root, "config", "user.email", "changes@example.invalid");
  must(root, "config", "commit.gpgSign", "false"); must(root, "config", "core.hooksPath", "/dev/null");
  if (initial) { writeFileSync(join(root, "tracked.txt"), "base\n"); must(root, "add", "."); must(root, "commit", "-m", "Initial"); }
  return { cwd: root, on: null };
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe("Changes calculations", () => {
  test("NUL paths, conflict groups, and two-sided files stay distinct", () => {
    const path = "src/odd\n[abc]*.txt";
    const files = parseStatus(`MM ${path}\0?? new.txt\0UU conflict.txt\0`), groups = groupsOf(files);
    expect(groups.staged.map((f) => f.path)).toEqual([path]);
    expect(groups.unstaged.map((f) => f.path)).toEqual([path, "new.txt", "conflict.txt"]);
    expect(groups.unstaged[2].status).toBe("U"); expect(displayPath(path)).toContain("\\n");
    expect(treeRows(fileTree(groups.unstaged), new Set(["unstaged:src"]), "unstaged").map((r) => r.path)).toEqual(["src", "conflict.txt", "new.txt"]);
    expect(() => parseStatus(" M incomplete")).toThrow();
    expect(() => parseStatus(" M ../outside\0")).toThrow();
  });
  test("file-to-directory changes preserve both nodes and every changed file", () => {
    const files = unifiedFiles({ groups: groupsOf(parseStatus(" D a\0?? a/b\0")) });
    const tree = fileTree(files), rows = treeRows(tree, new Set(), "changes");
    expect(tree.map((node) => [node.path, Boolean(node.file)])).toEqual([["a", false], ["a", true]]);
    expect(rows.filter((row) => row.file).map((row) => row.path).sort()).toEqual(["a", "a/b"]);
    expect(rows.map((row) => [row.path, row.depth])).toEqual([["a", 0], ["a/b", 1], ["a", 0]]);
    const collapsed = treeRows(tree, new Set(["changes:a"]), "changes");
    expect(collapsed.map((row) => [row.path, Boolean(row.file)])).toEqual([["a", false], ["a", true]]);
  });

  test("amend previous-only paths cannot hide changed descendants", () => {
    const groups = groupsOf(parseStatus("?? a/b\0"));
    const previous = parsePrevious("D\0a\0");
    for (const files of [unifiedFiles({ groups }, previous), [...previous, ...groups.unstaged]]) {
      const tree = fileTree(files), rows = treeRows(tree, new Set(), "changes");
      expect(tree.map((node) => [node.path, Boolean(node.file)])).toEqual([["a", false], ["a", true]]);
      expect(rows.filter((row) => row.file).map((row) => row.path).sort()).toEqual(["a", "a/b"]);
      expect(tree[0].children?.map((node) => node.path)).toEqual(["a/b"]);
    }
  });

  test("commit arguments preserve one complete multiline message verbatim", () => {
    const message = "\n  Keep spaces  \n\n# Keep this comment\nSecond detail\t \n\n";
    expect(commitArgs(message)).toEqual(["commit", "--cleanup=verbatim", "-m", message]);
    expect(commitArgs("First line\nSecond line")).toEqual(["commit", "--cleanup=verbatim", "-m", "First line\nSecond line"]);
    expect(() => commitArgs(" \t\r\n ")).toThrow("Enter a commit message");
    expect(() => commitArgs("Message\0body")).toThrow("NUL");
  });
});

describe("Changes preview calculations", () => {
  test("only an open active Changes panel replacing work enables preview", () => {
    const work = { id: "work", hidden: false }, panel = { id: "panel", hidden: false };
    const body = { id: "panel-body", active: "changes" };
    const root = { children: [work, { ...panel, children: [body] }] };
    expect(wideChanges(root)).toBe(false);
    work.hidden = true; expect(wideChanges(root)).toBe(true);
    body.active = "graph"; expect(wideChanges(root)).toBe(false);
    body.active = "changes"; root.children[1].hidden = true; expect(wideChanges(root)).toBe(false);
    expect(wideChanges({ children: [work, body] })).toBe(false);
  });

  test("numbers hunks, retains markers, and bounds rows and escaped lines", () => {
    const preview = parsePreview("diff --git a/a b/a\n@@ -4,2 +8,2 @@\n-old\n+new\n kept\n");
    expect(preview.rows.slice(2)).toEqual([
      { kind: "remove", old: 4, next: null, text: "-old" },
      { kind: "add", old: null, next: 8, text: "+new" },
      { kind: "context", old: 5, next: 9, text: " kept" },
    ]);
    const long = parsePreview("@@ -0,0 +1 @@\n+" + "\t".repeat(2100) + "\n" + "+more\n".repeat(4000));
    expect(long.rows).toHaveLength(PREVIEW_LIMITS.rows);
    expect(long.rows[1].text.length).toBeLessThanOrEqual(PREVIEW_LIMITS.line);
    expect(long.notice).toContain("3,000 rows");
    expect(parsePreview("")).toMatchObject({ state: "empty", rows: [] });
    expect(parsePreview("Binary files a/a and b/a differ\n").state).toBe("binary");
  });
});

describe("Changes preview real Git boundary", () => {
  test("combines staged and unstaged changes relative to HEAD", async () => {
    const context = repo();
    writeFileSync(join(context.cwd, "tracked.txt"), "index version\n"); must(context.cwd, "add", "tracked.txt");
    writeFileSync(join(context.cwd, "tracked.txt"), "complete working version\n");
    const snapshot = await readSnapshot(context, exec), file = unifiedFiles(snapshot)[0];
    const preview = await readPreview(snapshot, file, exec);
    expect(preview.rows.map((row) => row.text)).toContain("-base");
    expect(preview.rows.map((row) => row.text)).toContain("+complete working version");
    expect(preview.rows.some((row) => row.text.includes("index version"))).toBe(false);
    expect(must(context.cwd, "diff", "--cached")).toContain("+index version");
  });

  test("reads untracked and unborn additions with literal unusual paths without changing the index", async () => {
    for (const initial of [false, true]) {
      const context = repo(initial);
      for (const path of ["-odd [x]*\nname.txt", ":(glob)*.txt"]) {
        writeFileSync(join(context.cwd, path), "literal preview\n");
        let snapshot = await readSnapshot(context, exec);
        let file = unifiedFiles(snapshot).find((file) => file.path === path)!;
        const before = must(context.cwd, "ls-files", "--stage", "-z");
        expect((await readPreview(snapshot, file, exec)).rows.map((row) => row.text)).toContain("+literal preview");
        expect(must(context.cwd, "ls-files", "--stage", "-z")).toBe(before);
        must(context.cwd, "--literal-pathspecs", "add", "--", path);
        writeFileSync(join(context.cwd, path), "working addition\n");
        snapshot = await readSnapshot(context, exec); file = unifiedFiles(snapshot).find((file) => file.path === path)!;
        expect((await readPreview(snapshot, file, exec)).rows.map((row) => row.text)).toContain("+working addition");
      }
    }
  });

  test("shows deletions and binary metadata without a text fallback", async () => {
    const context = repo();
    writeFileSync(join(context.cwd, "binary.bin"), Buffer.from([0, 1, 2])); must(context.cwd, "add", "binary.bin");
    must(context.cwd, "commit", "-m", "Binary baseline");
    rmSync(join(context.cwd, "tracked.txt"));
    writeFileSync(join(context.cwd, "binary.bin"), Buffer.from([0, 3, 4]));
    writeFileSync(join(context.cwd, "new-binary.bin"), Buffer.from([0, 7, 8]));
    const snapshot = await readSnapshot(context, exec);
    for (const file of unifiedFiles(snapshot)) {
      const calls: string[][] = [];
      const preview = await readPreview(snapshot, file, async (program, argv, options) => {
        calls.push(argv); return exec(program, argv, options);
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]).toContain("--no-ext-diff"); expect(calls[0]).toContain("--no-textconv");
      if (file.path === "tracked.txt") expect(preview.rows.map((row) => row.text)).toContain("-base");
      else expect(preview.state).toBe("binary");
    }
  });

  test("shows previous-only amend changes for root and ordinary commits", async () => {
    const context = repo();
    for (const rootCommit of [true, false]) {
      if (!rootCommit) {
        writeFileSync(join(context.cwd, "tracked.txt"), "second commit\n"); must(context.cwd, "commit", "-am", "Second");
      }
      const snapshot = await readSnapshot(context, exec), previous = await readPrevious(snapshot, exec);
      const preview = await readPreview(snapshot, previous.files[0], exec);
      expect(preview.rows.map((row) => row.text)).toContain(rootCommit ? "+base" : "+second commit");
      if (!rootCommit) expect(preview.rows.map((row) => row.text)).toContain("-base");
    }
  });

  test("forwards remote execution and reports genuine Git errors", async () => {
    const context = repo(), snapshot = await readSnapshot(context, exec);
    const file = { path: "-remote.txt", group: "unstaged" as const, status: "A", xy: "??", untracked: true, conflict: false };
    const remote = { ...snapshot, on: "build-machine" };
    const calls: Array<{ argv: string[]; options: { cwd: string; on?: string | null } }> = [];
    const boundary: Exec = async (_program, argv, options) => {
      calls.push({ argv, options }); return { code: 1, stdout: "@@ -0,0 +1 @@\n+remote\n", stderr: "" };
    };
    expect((await readPreview(remote, file, boundary)).rows.at(-1)?.text).toBe("+remote");
    expect(calls[0].options).toEqual({ cwd: snapshot.root!, on: "build-machine" });
    expect(calls[0].argv.slice(-2)).toEqual(["/dev/null", "./-remote.txt"]);
    await expect(readPreview(remote, file, async () => ({ code: 2, stdout: "", stderr: "permission denied reading file" })))
      .rejects.toThrow("permission denied reading file");
    await expect(readPreview(remote, { ...file, untracked: false }, boundary)).rejects.toThrow("+remote");
  });
});

describe("Changes real Git boundary", () => {
  test("loads both groups and commits literal special filenames only", async () => {
    const context = repo(), root = context.cwd, path = "-odd [x]*\nname.txt";
    writeFileSync(join(root, "tracked.txt"), "index\n"); must(root, "add", "tracked.txt");
    writeFileSync(join(root, "tracked.txt"), "worktree\n");
    writeFileSync(join(root, path), "literal\n"); writeFileSync(join(root, "unrelated.txt"), "leave untracked\n");
    const snapshot = await readSnapshot(context, exec);
    expect(snapshot.groups.staged[0].path).toBe("tracked.txt");
    expect(snapshot.groups.unstaged.find((f) => f.path === "tracked.txt")).toBeDefined();
    const untracked = snapshot.groups.unstaged.find((file) => file.path === path);
    if (!untracked) throw new Error("Expected literal untracked path");
    expect((await perform(snapshot, { type: "commit", paths: [path], message: "Literal" }, exec)).ok).toBe(true);
    expect(must(root, "show", `HEAD:${path}`)).toBe("literal\n");
    expect(must(root, "show", "HEAD:tracked.txt")).toBe("base\n");
    expect((await readSnapshot(context, exec)).groups.unstaged.some((f) => f.path === "unrelated.txt")).toBe(true);
  });

  test("rolls back selected additions safely in an unborn index", async () => {
    const context = repo(false), root = context.cwd;
    writeFileSync(join(root, "new.txt"), "index\n"); must(root, "add", "new.txt");
    writeFileSync(join(root, "new.txt"), "newer work\n");
    writeFileSync(join(root, "keep.txt"), "keep\n"); must(root, "add", "keep.txt");
    const snapshot = await readSnapshot(context, exec);
    expect(snapshot.head).toBeNull();
    expect((await perform(snapshot, { type: "rollback", paths: ["new.txt"], confirmed: true }, exec)).ok).toBe(true);
    expect((await readSnapshot(context, exec)).groups.staged.map((file) => file.path)).toEqual(["keep.txt"]);
    expect(readFileSync(join(root, "keep.txt"), "utf8")).toBe("keep\n");
  });

  test("commit preserves the exact multiline message and includes the full selected workingtree file", async () => {
    const context = repo(), root = context.cwd;
    writeFileSync(join(root, "tracked.txt"), "staged only\n"); must(root, "add", "tracked.txt");
    writeFileSync(join(root, "tracked.txt"), "not committed\n");
    const snapshot = await readSnapshot(context, exec);
    const message = "\n  Subject with spaces  \n\n# Keep this line\nFirst detail\nSecond detail\t \n\n";
    expect((await perform(snapshot, { type: "commit", message, paths: ["tracked.txt"] }, exec)).ok).toBe(true);
    expect(must(root, "show", "HEAD:tracked.txt")).toBe("not committed\n");
    const object = must(root, "cat-file", "commit", "HEAD");
    expect(object.slice(object.indexOf("\n\n") + 2)).toBe(message);
    expect((await readSnapshot(context, exec)).files).toHaveLength(0);
  });

  test("preflight rejects branch changes and focus changes before Git writes", async () => {
    const context = repo(), root = context.cwd;
    writeFileSync(join(root, "tracked.txt"), "changed\n");
    const snapshot = await readSnapshot(context, exec);
    must(root, "switch", "-c", "other");
    expect((await perform(snapshot, { type: "commit", paths: ["tracked.txt"], message: "No" }, exec)).ok).toBe(false);
    expect((await readSnapshot(context, exec)).groups.staged).toHaveLength(0);
    const fresh = await readSnapshot(context, exec);
    let focused = true;
    const switchedExec: Exec = async (program, args, options) => { const result = await exec(program, args, options); focused = false; return result; };
    expect((await perform(fresh, { type: "commit", paths: ["tracked.txt"], message: "No" }, switchedExec, () => focused)).ok).toBe(false);
    expect((await readSnapshot(context, exec)).groups.staged).toHaveLength(0);
  });

  test("conflicts remain visible and block commit, stash, and rollback", async () => {
    const context = repo(), root = context.cwd;
    must(root, "switch", "-c", "side"); writeFileSync(join(root, "tracked.txt"), "side\n"); must(root, "commit", "-am", "Side");
    must(root, "switch", "main"); writeFileSync(join(root, "tracked.txt"), "main\n"); must(root, "commit", "-am", "Main");
    expect(git(root, "merge", "side").code).not.toBe(0);
    const snapshot = await readSnapshot(context, exec);
    expect(snapshot.groups.unstaged[0].status).toBe("U");
    for (const action of [
      { type: "stash" as const, paths: ["tracked.txt"] },
      { type: "rollback" as const, paths: ["tracked.txt"], confirmed: true },
      { type: "commit" as const, paths: ["tracked.txt"], message: "No" },
    ]) expect((await perform(snapshot, action, exec)).ok).toBe(false);
  });

  test("controller refreshes file status without preview reads and isolates drafts", async () => {
    const first = repo(), second = repo(); let context = first;
    writeFileSync(join(first.cwd, "tracked.txt"), "first edit\n");
    const calls: string[][] = [];
    const listing: Exec = async (program, argv, options) => { calls.push(argv); return exec(program, argv, options); };
    const controller = new ChangesController({ exec: listing, location: () => context });
    const message = "Keep my draft\n\nWith its detail";
    await controller.refresh(); controller.setDraft(message);
    writeFileSync(join(first.cwd, "tracked.txt"), "second edit\n");
    await controller.refresh();
    expect(controller.files().map((file) => file.path)).toEqual(["tracked.txt"]);
    expect(calls.some((argv) => argv.includes("diff") || argv.includes("show") || argv.includes("cat-file") || argv.includes("ls-files"))).toBe(false);
    context = second; await controller.refresh(); expect(controller.draft().message).toBe("");
    context = first; await controller.refresh(); expect(controller.draft().message).toBe(message);
    await controller.mutate({ type: "commit" }); expect(controller.draft().message).toBe(message);
    expect(controller.error).not.toBeNull();
    controller.toggleFiles(["tracked.txt"]); await controller.mutate({ type: "commit" });
    expect(controller.draft().message).toBe(""); controller.close();
  });

  test("failed Git hooks retain the complete draft and successful commits clear it", async () => {
    const context = repo(), root = context.cwd, message = "Preserve this message\n\n# Including comments\n  detail  \n\n";
    writeFileSync(join(root, "tracked.txt"), "ready to commit\n"); must(root, "add", "tracked.txt");
    const hook = join(root, ".git", "hooks", "pre-commit");
    must(root, "config", "core.hooksPath", ".git/hooks");
    writeFileSync(hook, "#!/bin/sh\necho 'Hook rejected this commit' >&2\nexit 1\n"); chmodSync(hook, 0o755);
    const controller = new ChangesController({ exec, location: () => context });
    try {
      await controller.refresh(); controller.toggleFiles(["tracked.txt"]); controller.setDraft(message);
      const before = must(root, "rev-parse", "HEAD");
      await controller.mutate({ type: "commit" });
      expect(controller.error).toContain("Hook rejected this commit");
      expect(controller.draft()).toEqual({ message });
      expect(must(root, "rev-parse", "HEAD")).toBe(before);
      expect(controller.snapshot?.groups.staged).toHaveLength(1);
      writeFileSync(hook, "#!/bin/sh\nexit 0\n");
      await controller.mutate({ type: "commit" });
      expect(controller.error).toBeNull();
      expect(controller.draft()).toEqual({ message: "" });
      const object = must(root, "cat-file", "commit", "HEAD");
      expect(object.slice(object.indexOf("\n\n") + 2)).toBe(message);
    } finally { controller.close(); }
  });

  test("successful commits do not erase message edits made while Git is running", async () => {
    const context = repo(), root = context.cwd;
    writeFileSync(join(root, "tracked.txt"), "ready to commit\n"); must(root, "add", "tracked.txt");
    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const delayed: Exec = async (program, argv, options) => {
      if (argv.includes("commit")) { entered.resolve(); await resume.promise; }
      return exec(program, argv, options);
    };
    const controller = new ChangesController({ exec: delayed, location: () => context });
    await controller.refresh();
    controller.toggleFiles(["tracked.txt"]);
    const committed = "Original message\n\nOriginal detail\n", edited = "Next message\n\nTyped during a hook\n";
    controller.setDraft(committed);
    const pending = controller.mutate({ type: "commit" });
    try {
      await entered.promise;
      expect(controller.busy).toBe(true);
      controller.setDraft(edited);
      resume.resolve(); await pending;
      expect(controller.error).toBeNull();
      expect(controller.draft()).toEqual({ message: edited });
      const object = must(root, "cat-file", "commit", "HEAD");
      expect(object.slice(object.indexOf("\n\n") + 2)).toBe(committed);
    } finally {
      resume.resolve(); await pending; controller.close();
    }
  });

  test("refresh keeps filenames and inclusion stable until status arrives without loading content", async () => {
    const context = repo();
    writeFileSync(join(context.cwd, "tracked.txt"), "displayed edit\n");
    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    let hold = false;
    const calls: string[][] = [];
    const delayed: Exec = async (program, argv, options) => {
      calls.push(argv);
      const result = await exec(program, argv, options);
      if (hold && argv.includes("status")) { hold = false; entered.resolve(); await resume.promise; }
      return result;
    };
    const controller = new ChangesController({ exec: delayed, location: () => context });
    await controller.refresh(); controller.toggleFiles(["tracked.txt"]);
    writeFileSync(join(context.cwd, "arriving.txt"), "new file content\n");
    hold = true;
    const refresh = controller.refresh();
    try {
      await entered.promise;
      expect(controller.loading).toBe(true);
      expect(controller.files().map((file) => file.path)).toEqual(["tracked.txt"]);
      expect([...controller.checked]).toEqual(["tracked.txt"]);
      resume.resolve(); await refresh;
      expect(controller.loading).toBe(false);
      expect(controller.files().map((file) => file.path).sort()).toEqual(["arriving.txt", "tracked.txt"]);
      expect([...controller.checked]).toEqual(["tracked.txt"]);
      expect(controller.checked.has("arriving.txt")).toBe(false);
      const before = calls.length;
      controller.toggleFiles(["arriving.txt"]);
      expect(controller.checked.has("arriving.txt")).toBe(true);
      expect(calls).toHaveLength(before);
      expect(calls.some((argv) => argv.includes("diff") || argv.includes("show") || argv.includes("cat-file") || argv.includes("ls-files"))).toBe(false);
    } finally { resume.resolve(); await refresh; controller.close(); }
  });

  test("changing repository context clears filenames and inclusion before the new snapshot arrives", async () => {
    const first = repo(), second = repo();
    let context = first, hold = false;
    writeFileSync(join(first.cwd, "tracked.txt"), "first repository edit\n");
    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const delayed: Exec = async (program, argv, options) => {
      const result = await exec(program, argv, options);
      if (hold) { hold = false; entered.resolve(); await resume.promise; }
      return result;
    };
    const controller = new ChangesController({ exec: delayed, location: () => context });
    await controller.refresh();
    controller.toggleFiles(["tracked.txt"]);
    expect(controller.files().map((file) => file.path)).toEqual(["tracked.txt"]);
    expect(controller.checked.has("tracked.txt")).toBe(true);
    context = second; hold = true;
    const refresh = controller.refresh();
    try {
      await entered.promise;
      expect(controller.files()).toEqual([]);
      expect(controller.checked.size).toBe(0);
      expect(controller.snapshot).toBeNull();
      resume.resolve(); await refresh;
      expect(controller.snapshot?.root).toBe(second.cwd);
      expect(controller.files()).toEqual([]);
    } finally {
      resume.resolve(); await refresh; controller.close();
    }
  });

  test("obsolete repository loads cannot replace a newer context or a closed view", async () => {
    const first = repo(), second = repo(); let context = first;
    const deferred = () => Promise.withResolvers<void>();
    const entered = deferred(), resume = deferred();
    let holdFirst = true;
    const delayed: Exec = async (program, argv, options) => {
      const result = await exec(program, argv, options);
      if (holdFirst) { holdFirst = false; entered.resolve(); await resume.promise; }
      return result;
    };
    const controller = new ChangesController({ exec: delayed, location: () => context });
    const obsolete = controller.refresh(); await entered.promise;
    context = second; await controller.refresh(); resume.resolve(); await obsolete;
    expect(controller.snapshot?.root).toBe(second.cwd);
    controller.close();

    const closeEntered = deferred(), closeResume = deferred();
    let holdClose = true;
    const closeExec: Exec = async (program, argv, options) => {
      const result = await exec(program, argv, options);
      if (holdClose) { holdClose = false; closeEntered.resolve(); await closeResume.promise; }
      return result;
    };
    const closed = new ChangesController({ exec: closeExec, location: () => first });
    const pending = closed.refresh(); await closeEntered.promise; closed.close(); closeResume.resolve(); await pending;
    expect(closed.snapshot).toBeNull();
  });

  test("no-folder, non-repository, clean, and select-all states use real Git", async () => {
    expect((await readSnapshot({}, exec)).state).toBe("nofolder");
    const outside = mkdtempSync(join(tmpdir(), "herdr-no-repo-")); roots.push(outside);
    expect((await readSnapshot({ cwd: outside }, exec)).state).toBe("norepo");
    const context = repo();
    expect((await readSnapshot(context, exec)).files).toHaveLength(0);
    rmSync(join(context.cwd, "tracked.txt")); writeFileSync(join(context.cwd, "new.txt"), "new\n");
    const controller = new ChangesController({ exec, location: () => context });
    await controller.refresh();
    expect(controller.checked.size).toBe(0);
    const paths = controller.files().map((file) => file.path);
    controller.toggleFiles(paths); expect(controller.checked.size).toBe(2);
    controller.toggleFiles(paths); expect(controller.checked.size).toBe(0);
    controller.toggleFiles(paths);
    controller.setDraft("Selected changes"); await controller.mutate({ type: "commit" });
    expect(controller.snapshot?.files).toHaveLength(0); controller.close();
  });
});

describe("Changes live space context", () => {
  const spaces = [
    { id: "a", active: true, folder: "/startup", machine: null, tabs: [{ id: "ta" }] },
    { id: "b", active: false, folder: "/startup", machine: "remote", tabs: [{ id: "tb" }] },
  ];
  const panes = [{ pane: "pa", tab: "ta", cwd: "/live/a" }, { pane: "pb", tab: "tb", cwd: "/live/b" }];

  test("live focus wins active snapshot lag and identical startup folders", () => {
    expect(resolveContext(spaces, panes, { space: "a", tab: "ta", pane: "pa", cwd: "/fallback/a" }))
      .toEqual({ space: "a", cwd: "/live/a", on: null });
    expect(resolveContext(spaces, panes, { space: "b", tab: "tb", pane: "pb", cwd: "/fallback/b" }))
      .toEqual({ space: "b", cwd: "/live/b", on: "remote" });
  });

  test("foreign panes cannot lend cwd to a different tab or machine", () => {
    expect(resolveContext(spaces, panes, { space: "b", tab: "tb", pane: "pa", cwd: "/fallback/b" }).cwd).toBe("/fallback/b");
    expect(resolveContext(spaces, [{ pane: "pb", tab: "ta", cwd: "/wrong" }],
      { space: "b", tab: "tb", pane: "pb", cwd: null })).toEqual({ space: "b", cwd: "/startup", on: "remote" });
    expect(resolveContext(spaces, [{ pane: "pb", tab: "unknown", cwd: "/wrong" }],
      { space: "b", tab: "unknown", pane: "pb", cwd: null }).cwd).toBe("/startup");
  });

  test("missing and mod focus fall back without borrowing stale focus", () => {
    expect(resolveContext(spaces, panes, null)).toEqual({ space: "a", cwd: "/startup", on: null });
    expect(resolveContext(spaces, panes, { space: "b", tab: "tb", pane: "mod", cwd: "" }))
      .toEqual({ space: "b", cwd: "/startup", on: "remote" });
    expect(resolveContext(spaces, panes, { space: "gone", tab: "tb", pane: "pb", cwd: "/stale" }))
      .toEqual({ space: "a", cwd: "/startup", on: null });
    expect(resolveContext([], panes, { space: "gone", tab: "tb", pane: "pb", cwd: "/stale" }))
      .toEqual({ space: null, cwd: null, on: null });
    expect(resolveContext([{ id: "empty", active: true, folder: "", machine: null, tabs: [] }], [], null).cwd).toBeNull();
  });

  test("standalone terminal machine comes from its address", () => {
    expect(resolveContext(spaces, panes, { space: "b", tab: "tb", pane: null, terminal: "other/session", cwd: "/standalone" }))
      .toEqual({ space: "b", cwd: "/standalone", on: "other" });
  });

  test("same repository across spaces reloads and cancels delayed status results", async () => {
    const base = repo();
    writeFileSync(join(base.cwd, "tracked.txt"), "old space edit\n");
    let context: Location = { ...base, space: "a" }, hold = false;
    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const delayed: Exec = async (program, argv, options) => {
      const result = await exec(program, argv, options);
      if (hold && argv.includes("status")) { hold = false; entered.resolve(); await resume.promise; }
      return result;
    };
    const controller = new ChangesController({ exec: delayed, location: () => context });
    await controller.refresh(); controller.setDraft("Shared repository draft");
    controller.toggleFiles(["tracked.txt"]);
    hold = true;
    const obsolete = controller.refresh();
    try {
      await entered.promise;
      context = { ...base, space: "b" };
      expect(controller.transition()).toBe(true);
      expect(controller.snapshot).toBeNull(); expect(controller.files()).toEqual([]); expect(controller.error).toBeNull();
      writeFileSync(join(base.cwd, "arriving.txt"), "new space file\n");
      await controller.refresh();
      const snapshot = controller.snapshot;
      expect(controller.files().map((file) => file.path).sort()).toEqual(["arriving.txt", "tracked.txt"]);
      expect(controller.checked.size).toBe(0);
      expect(controller.draft().message).toBe("Shared repository draft");
      resume.resolve(); await obsolete;
      expect(controller.snapshot).toBe(snapshot); expect(controller.checked.size).toBe(0); expect(controller.error).toBeNull();
    } finally { resume.resolve(); await obsolete; }
    controller.close();
  });

  test("same path on different machines isolates drafts and guards stale actions before render", async () => {
    const base = repo(); writeFileSync(join(base.cwd, "tracked.txt"), "edit\n");
    let context: Location = { ...base, space: "a", on: "machine-a" };
    const calls: { argv: string[]; on: string | null | undefined }[] = [];
    const forwarded: Exec = async (program, argv, options) => {
      calls.push({ argv, on: options.on });
      return exec(program, argv, { cwd: options.cwd, on: null });
    };
    const controller = new ChangesController({ exec: forwarded, location: () => context });
    await controller.refresh(); controller.setDraft("Machine A");
    context = { ...base, space: "b", on: "machine-b" };
    const before = calls.length;
    await controller.mutate({ type: "stash" }); controller.toggleFiles(["tracked.txt"]); controller.setDraft("Stale input");
    expect(calls).toHaveLength(before);
    await controller.refresh(); expect(controller.draft().message).toBe("");
    expect(controller.snapshot?.on).toBe("machine-b"); controller.setDraft("Machine B");
    context = { ...base, space: "a", on: "machine-a" }; await controller.refresh();
    expect(controller.draft().message).toBe("Machine A");
    expect(calls.some((call) => call.on === "machine-b")).toBe(true);
    expect(calls.some((call) => call.argv.includes("add"))).toBe(false);
    controller.close();
  });

  test("a delayed failed load cannot publish its error after a space transition", async () => {
    const base = repo(); let context: Location = { ...base, space: "a" }, hold = true;
    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const delayed: Exec = async (program, argv, options) => {
      if (hold) { hold = false; entered.resolve(); await resume.promise; throw new Error("Obsolete space failure"); }
      return exec(program, argv, options);
    };
    const controller = new ChangesController({ exec: delayed, location: () => context });
    const obsolete = controller.refresh();
    try {
      await entered.promise; context = { ...base, space: "b" }; await controller.refresh();
      const snapshot = controller.snapshot;
      resume.resolve(); await obsolete;
      expect(controller.snapshot).toBe(snapshot); expect(controller.error).toBeNull();
    } finally { resume.resolve(); await obsolete; controller.close(); }
  });
});

test("Changes native tree, wide-only selected preview, and context scheduling preserve inclusion", async () => {
  const first = repo(), second = repo();
  writeFileSync(join(first.cwd, "tracked.txt"), "first native edit\n");
  writeFileSync(join(second.cwd, "tracked.txt"), "second native edit\n");
  writeFileSync(join(first.cwd, "first-only.txt"), "first-only content\n");
  writeFileSync(join(second.cwd, "second-only.txt"), "second-only content\n");
  mkdirSync(join(first.cwd, "src")); writeFileSync(join(first.cwd, "src", "nested.txt"), "nested private content\n");
  const script = `
    import { mock } from "bun:test";
    import assert from "node:assert/strict";
    import { unlinkSync } from "node:fs";
    let rendering = false, lazyRendering = false, virtualHandles = 0, queries = 0, drawn = [], nodes = [], lazyRenders = [], focus, activeHandle;
    let contentReads = 0, notifications = 0, invalidNotifications = 0, spawnedNotifications = 0, holdPreview = false, heldPreview = null, failPreview = false;
    let zoom = 1;
    let currentTheme = {
      background: "#112233", foreground: "#f1f5f9", accent: "#112233",
      solid: "#112233", solid_foreground: "#112233", hover: "#112233",
      input: "#112233", muted: "#112233", raised: "#112233", border: "#112233",
      ansi1: "#aa1111", ansi2: "#11aa11", ansi4: "#4477dd",
    };
    const work = { id: "work", hidden: false }, panelBody = { id: "panel-body", active: "changes" };
    const panel = { id: "panel", hidden: false, children: [panelBody] };
    const layoutTree = { children: [work, panel] };
    const spaces = [
      { id: "a", active: true, folder: "/same-startup", machine: null, tabs: [{ id: "ta" }] },
      { id: "b", active: false, folder: "/same-startup", machine: null, tabs: [{ id: "tb" }] },
      { id: "c", active: false, folder: "/same-startup", machine: null, tabs: [{ id: "tc" }] },
    ];
    const panes = [
      { pane: "pa", tab: "ta", cwd: ${JSON.stringify(first.cwd)} },
      { pane: "pb", tab: "tb", cwd: ${JSON.stringify(second.cwd)} },
      { pane: "pc", tab: "tc", cwd: ${JSON.stringify(first.cwd)} },
    ];
    const choose = (id) => { const pane = panes.find(p => p.pane === "p" + id); focus = { space: id, tab: pane.tab, pane: pane.pane, cwd: pane.cwd }; };
    choose("a");
    const element = (kind = "div") => {
      const data = { kind, styles: {}, children: [] };
      const node = new Proxy(data, { get: (_, key) => {
        if (key === "then") return undefined;
        if (key === "data") return data;
        if (key === "when") return (condition, apply) => { if (condition) apply(node); return node; };
        if (key === "child") return (value) => {
          data.children.push(value); if (value?.data) value.data.parent = node;
          if (typeof value === "string") drawn.push(value); return node;
        };
        if (key === "children") return (values) => { for (const value of values) node.child(value); return node; };
        return (...args) => {
          if (key === "role") assert(["group", "button"].includes(args[0]), "unsupported native accessibility role: " + args[0]);
          if (String(key).startsWith("on_")) assert.equal(lazyRendering, false, "handler registration inside native lazy callback: " + String(key));
          data.styles[key] = args; return node;
        };
      } });
      nodes.push(node); return node;
    };
    class Input {
      text = ""; events = new Map(); writes = [];
      static new() { return new Input(); }
      set_soft_wrap() {}
      on(name, callback) { this.events.set(name, callback); }
      value() { return this.text; }
      set_value(value) {
        assert.equal(rendering, false, "native Textarea.set_value during render");
        this.writes.push(value); this.text = value; this.events.get("change")?.({}, cx);
      }
      release() { assert.equal(rendering, false); }
    }
    class PathBuilder {
      commands = [];
      static stroke(width) { const path = new PathBuilder(); path.commands.push(["stroke", width]); return path; }
      move_to(...point) { this.commands.push(["move_to", ...point]); return this; }
      line_to(...point) { this.commands.push(["line_to", ...point]); return this; }
      cubic_bezier_to(...points) { this.commands.push(["cubic_bezier_to", ...points]); return this; }
      build() { return this.commands; }
    }
    globalThis.window = { paint_path: (path, color) => element("painted-path").path(path).text_color(color) };
    mock.module("gpui-kit", () => ({ View: class {}, PathBuilder, div: () => element(), svg: () => element("svg"), image: () => element("image") }));
    mock.module("gpui-base", () => ({
      h_flex: () => element("h_flex"), v_flex: () => element("v_flex"),
      Checkbox: { new: (id) => element("checkbox").id(id) }, TextareaState: Input, Textarea: { new: () => element("textarea") },
      VirtualListScrollHandle: { new: () => { virtualHandles++; return { release() {}, scroll_to_item() {} }; } },
      Scrollbar: { vertical: () => element("vertical-scrollbar"), horizontal: (id) => element("horizontal-scrollbar").scroll_target(id) },
      v_virtual_list: (id, count, height, _key, draw) => {
        const list = element("virtual-list").id(id).row_height(height);
        lazyRenders.push(() => {
          lazyRendering = true;
          try { list.children(draw({ start: 0, end: count })); } finally { lazyRendering = false; }
        });
        return list;
      },
    }));
    mock.module("herdr", () => ({
      spaces: () => spaces, panes: () => panes, focused: () => focus,
      layout: () => layoutTree,
      settings: () => ({ zoom }),
      theme: () => currentTheme, setShared() {},
      exec: async (program, argv, options) => {
        assert.equal(rendering, false, "Git queried during render"); queries++;
        const content = argv.includes("diff") || argv.includes("diff-tree") || argv.includes("cat-file");
        if (content) {
          contentReads++;
          assert(work.hidden && !panel.hidden && panelBody.active === "changes", "content read outside expanded Changes");
          assert(!view.controller.busy && !view.controller.loading, "content read during repository operation");
          if (failPreview && !holdPreview) { failPreview = false; return { code: 2, stdout: "", stderr: "Preview fixture failure" }; }
        }
        const result = Bun.spawnSync([program, ...argv], { cwd: options.cwd, env: ${JSON.stringify(env)} });
        if (content && holdPreview) {
          holdPreview = false;
          const gate = Promise.withResolvers(); heldPreview = gate.resolve; await gate.promise;
        }
        if (content && failPreview) { failPreview = false; return { code: 2, stdout: "", stderr: "Preview fixture failure" }; }
        return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
      },
    }));
    const once = [], repeat = [], pending = [];
    const register = (list, callback) => {
      const timer = { callback, cancelled: false, cancel() { this.cancelled = true; } };
      list.push(timer); return timer;
    };
    const cx = {
      focus_handle: () => {
        const handle = { is_focused: () => activeHandle === handle, focus() { activeHandle = handle; } };
        return handle;
      },
      notify() { assert.equal(rendering, false, "native notify during render"); notifications++; },
      spawn(callback) {
        assert.equal(rendering, false, "spawn starts action during render");
        let active = true;
        const spawned = { ...cx, notify() {
          if (!active) { invalidNotifications++; return; }
          spawnedNotifications++; cx.notify();
        } };
        pending.push(Promise.resolve(callback(spawned)).finally(() => { active = false; }));
      },
      timer: { after: (_ms, callback) => register(once, callback), every: (_ms, callback) => register(repeat, callback) },
    };
    const triggering = (callback) => {
      let active = true;
      const eventCx = { ...cx, notify() {
        if (!active) { invalidNotifications++; return; }
        cx.notify();
      }, stop_propagation() {} };
      try { return callback(eventCx); } finally { active = false; }
    };
    const settle = async () => { while (pending.length) await Promise.all(pending.splice(0)); };
    const flush = async () => { for (const timer of once.splice(0)) if (!timer.cancelled) triggering(timer.callback); await settle(); };
    const tick = async () => { for (const timer of repeat) if (!timer.cancelled) triggering(timer.callback); await flush(); };
    const layoutLazyLists = () => { for (const draw of lazyRenders.splice(0)) draw(); };
    // Static imports would resolve unavailable platform modules before these native mocks register.
    const { v_virtual_list } = await import("gpui-base");
    for (const handler of ["on_click", "on_mouse_down", "on_change", "on_key_down", "on_hover", "on_scroll_wheel", "on_size_change"]) {
      v_virtual_list("guard-" + handler, 1, 24, () => "row", () => [element()[handler](() => {})]);
      assert.throws(layoutLazyLists, /handler registration inside native lazy callback/, handler + " must respect native layout restrictions");
    }
    // Register mocks before dynamically importing this platform-only module.
    // Assertions inspect render structure, not native GPUI pixels.
    const { default: Changes } = await import(${JSON.stringify(new URL("../herdr/mods/madpo-changes/main.js", import.meta.url).href)});
    const view = new Changes(); view.init({}, cx); await settle();
    const render = () => {
      drawn = []; nodes = []; lazyRenders = []; rendering = true;
      try { const root = view.render(cx); layoutLazyLists(); return root; } finally { rendering = false; }
    };
    const byId = (suffix) => {
      const node = nodes.find(node => node.data.styles.id?.[0] === view.id + suffix);
      assert(node, "missing rendered control " + suffix); return node;
    };
    const textOf = (node) => typeof node === "string" ? [node] : (node?.data?.children ?? []).flatMap(textOf);
    const sourceRows = (side) => nodes.filter(node => node.data.styles.id?.[0]?.startsWith(view.id + "-diff-" + side + "-row-"));
    const sourceText = (side) => sourceRows(side).flatMap(textOf).filter(text => !text.startsWith("@@ "));
    const emit = (node, name, event = {}) => {
      let stopped = false;
      const handler = node.data.styles[name]?.find(value => typeof value === "function");
      assert.equal(typeof handler, "function", "missing handler " + name);
      triggering((eventCx) => handler(event, { ...eventCx, stop_propagation() { stopped = true; } }));
      return stopped;
    };
    const key = (value) => {
      const tree = nodes.find(node => node.data.styles.accessibility_label?.[0]?.startsWith("Changed files."));
      return emit(tree, "on_key_down", { key: value });
    };
    const rgb = (color) => [1, 3, 5].map(start => parseInt(color.slice(start, start + 2), 16) / 255);
    const luminance = (channels) => channels.map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
      .reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0);
    const contrastOnFill = (foreground, fill, background) => {
      const alpha = parseInt(fill.slice(7, 9), 16) / 255, base = rgb(background);
      const composite = rgb(fill).map((value, index) => value * alpha + base[index] * (1 - alpha));
      const a = luminance(rgb(foreground)), b = luminance(composite);
      return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    };
    const assertReadableChange = (index, sides, token) => {
      const saved = currentTheme;
      const light = {
        ...saved, background: "#f7f8fa", foreground: "#20252b",
        ansi1: "#b42318", ansi2: "#157f3b", ansi4: "#235ed1",
      };
      for (const palette of [saved, light]) {
        currentTheme = palette; render();
        const row = byId("-diff-row-" + index), background = byId("-preview").data.styles.bg[0];
        for (const side of sides) {
          const fill = row.data.children[side === "left" ? 0 : 2].data.styles.bg[0];
          const foreground = byId("-diff-" + side + "-row-" + index).data.styles.text_color[0];
          assert.equal(fill, palette[token] + "40");
          assert.equal(foreground, palette.foreground, "source text must retain the theme foreground");
          assert(contrastOnFill(foreground, fill, background) >= 4.5,
            side + " source must remain readable over the rendered change fill");
        }
        assert(nodes.some(node => node.data.kind === "painted-path" && node.data.styles.text_color[0] === palette[token]),
          "connectors must use the same semantic base color as their region");
      }
      currentTheme = saved; render();
    };
    const assertTreeThumb = () => {
      const height = view.listHeight[view.id + "-tree-y"], content = view.rows().length * 24;
      const max = Math.max(0, content - height), top = view.scrollTop[view.id + "-tree-y"];
      assert(top >= 0 && top <= max, "tree offset must stay within the measured viewport bounds");
      const thumb = nodes.find(node => node.data.styles.id?.[0] === view.id + "-tree-thumb");
      if (max === 0) {
        assert.equal(thumb, undefined, "a tree without overflow must hide its thumb");
        assert.equal(top, 0); return;
      }
      assert(thumb, "an overflowing tree must expose a draggable thumb");
      const thumbHeight = Math.min(height, Math.max(24, height * height / content));
      assert.equal(thumb.data.styles.h[0], thumbHeight, "thumb height must represent visible content with a usable minimum");
      assert(Math.abs(thumb.data.styles.top[0] - top / max * (height - thumbHeight)) < 1e-8,
        "thumb position must reflect the list's shared offset");
      const rows = view.rows();
      for (const row of byId("-tree-y").data.children) {
        const index = rows.findIndex(item => row.data.styles.id[0] === view.id + "-row-" + (item.file ? "file" : "folder") + "-" + item.path);
        assert(index >= 0);
        assert.equal(row.data.styles.top[0], index * 24 - top, "virtualized rows must use the scrollbar's shared offset");
      }
    };
    const onlySelected = (suffix) => {
      const rows = nodes.filter(node => node.data.styles.id?.[0]?.startsWith(view.id + "-row-"));
      assert.deepEqual(rows.filter(node => node.data.styles.bg?.[0] === currentTheme.foreground + "1f").map(node => node.data.styles.id[0]), [view.id + suffix]);
    };
    assert.equal(view.controller.snapshot.space, "a");
    view.controller.setDraft("Draft from A");
    for (const [width, height] of [[320, 300], [640, 480], [1440, 600]]) {
      const before = queries, root = render();
      emit(root, "on_size_change", { width, height });
      const sized = render(), [column, footer] = sized.data.children;
      assert.equal(column.data.kind, "v_flex"); assert.deepEqual(column.data.styles.w_full, []);
      assert.deepEqual(column.data.styles.flex_1, []); assert.deepEqual(column.data.styles.min_h, [0]);
      assert.equal(column.data.styles.h_full, undefined, "list must not claim the footer's height");
      assert.equal(column.data.styles.w, undefined, "list must never use the former 48% split");
      assert.equal(footer.data.kind, "v_flex"); assert.deepEqual(footer.data.styles.flex_none, []);
      const tree = column.data.children.at(-1), viewport = tree.data.children[1];
      assert.deepEqual(tree.data.styles.flex_1, []); assert.deepEqual(tree.data.styles.min_h, [0]);
      assert.deepEqual(viewport.data.styles.flex_1, []); assert.deepEqual(viewport.data.styles.min_h, [24]);
      assert.deepEqual(byId("-tree-x").data.styles.absolute, []);
      assert.deepEqual(byId("-tree-x").data.styles.right, [16], "horizontal content must reserve the vertical scrollbar strip");
      const track = byId("-tree-scrollbar");
      assert.deepEqual(track.data.styles.w, [16]);
      assert.equal(track.data.parent, byId("-tree-x").data.parent, "the vertical track must not scroll with horizontal content");
      const available = height - footer.data.styles.h[0] - column.data.children[0].data.styles.h[0]
        - tree.data.children[0].data.styles.h[0] - tree.data.children[2].data.styles.h[0];
      assert(available >= 24, "normal sidebar height must reserve at least one complete file row");
      emit(byId("-tree-y"), "on_size_change", { width, height: available });
      render();
      const visible = byId("-tree-y");
      assert.deepEqual(visible.data.styles.overflow_hidden, []);
      assert.deepEqual(visible.data.styles.size_full, []);
      assert(visible.data.children.length > 0 && visible.data.children.length <= Math.ceil(available / 24) + 1);
      assert(visible.data.children.every(row => typeof row.data.styles.on_click?.[0] === "function"),
        "visible rows must register handlers during ordinary render");
      if (available >= 96) assert(drawn.includes("tracked.txt") && drawn.includes("first-only.txt") && drawn.includes("nested.txt"));
      assert(nodes.some(node => node.data.kind === "textarea"));
      assert.equal(nodes.filter(node => node.data.kind === "virtual-list").length, 0);
      assert.equal(virtualHandles, 0, "ordinary-render lists must not allocate native lazy-list handles");
      assertTreeThumb();
      assert(!nodes.some(node => node.data.kind === "vertical-scrollbar"),
        "the visible tree scrollbar must drive the ordinary list, not a native scrolling-list mock");
      assert.equal(nodes.filter(node => node.data.kind === "horizontal-scrollbar").length, 1);
      assert.equal(nodes.find(node => node.data.kind === "horizontal-scrollbar").data.styles.scroll_target[0], view.id + "-tree-x");
      assert(!nodes.some(node => String(node.data.styles.id?.[0]).includes("-diff")));
      assert(!nodes.some(node => node.data.styles.id?.[0] === view.id + "-preview"));
      for (const content of ["first native edit", "first-only content", "nested private content"]) assert(!drawn.includes(content));
      assert.equal(queries, before, "resizing and rendering must not read Git");
    }
    assert.equal(view.controller.checked.size, 0);
    assert(drawn.includes("3 files · 0 selected"));
    assert.equal(byId("-commit").data.styles.disabled[0], true, "a draft alone must not enable a normal commit");
    const beforeSelection = queries;
    emit(byId("-row-file-tracked.txt"), "on_click"); render();
    assert.equal(view.controller.checked.has("tracked.txt"), false);
    assert.equal(byId("-check-tracked.txt").data.styles.checked[0], false);
    onlySelected("-row-file-tracked.txt");
    assert(byId("-row-file-tracked.txt").data.styles.accessibility_label[0].startsWith("Preview tracked.txt, "));
    for (let i = 0; i < 3; i++) { emit(byId("-row-file-tracked.txt"), "on_click"); render(); }
    key("enter"); render(); assert.equal(view.controller.checked.has("tracked.txt"), false);
    assert.equal(key("space"), false); render(); assert.equal(view.controller.checked.has("tracked.txt"), false);
    assert.equal(byId("-commit").data.styles.disabled[0], true, "preview activation must not enable a commit");
    const box = byId("-check-tracked.txt");
    let stopped = false;
    box.data.styles.on_mouse_down[1]({}, { ...cx, stop_propagation() { stopped = true; } });
    assert(stopped, "checkbox mouse down must not focus or activate its row");
    emit(box, "on_change", true);
    if (!emit(box, "on_click")) emit(byId("-row-file-tracked.txt"), "on_click");
    render(); assert.equal(view.controller.checked.has("tracked.txt"), true, "checkbox click must toggle exactly once");
    assert.equal(byId("-check-tracked.txt").data.styles.checked[0], true);
    assert.equal(byId("-commit").data.styles.disabled[0], false, "checkbox inclusion must enable a valid commit");
    for (let i = 0; i < 3; i++) { emit(byId("-row-file-tracked.txt"), "on_click"); render(); }
    key("enter"); render(); key("space"); render();
    assert.equal(view.controller.checked.has("tracked.txt"), true, "row activation must preserve checked files");
    const keyboardBox = byId("-check-tracked.txt");
    view.handles["check-tracked.txt"].focus();
    assert.equal(key("space"), false, "tree must leave checkbox-focused Space to the native Checkbox");
    assert.equal(keyboardBox.data.styles.on_key_down, undefined, "native Checkbox owns keyboard activation");
    assert(emit(keyboardBox, "on_change", false)); render();
    assert.equal(view.controller.checked.has("tracked.txt"), false, "one native checkbox change toggles once");
    assert(emit(byId("-check-tracked.txt"), "on_change", true)); render();
    view.handles.tree.focus(); render();
    const focusedRow = byId("-row-file-tracked.txt");
    assert.equal(focusedRow.data.styles.border_color[0], "#112233", "keyboard focus must retain a ring");
    assert.equal(focusedRow.data.styles.bg[0], currentTheme.foreground + "1f", "direct interaction must highlight the acted-on row");
    emit(byId("-row-folder-src"), "on_click"); render(); assert(!drawn.includes("nested.txt"));
    key("enter"); render(); assert(drawn.includes("nested.txt"));
    emit(byId("-folder-src"), "on_change", true); render();
    assert(view.controller.checked.has("src/nested.txt"));
    assert.equal(byId("-check-src/nested.txt").data.styles.checked[0], true);
    assert.equal(byId("-check-tracked.txt").data.styles.checked[0], true);
    onlySelected("-row-folder-src");
    emit(byId("-check-src/nested.txt"), "on_change", false); render();
    assert(!view.controller.checked.has("src/nested.txt"));
    assert.equal(byId("-folder-src").data.styles.checked[0], false);
    onlySelected("-row-file-src/nested.txt");
    emit(byId("-folder-src"), "on_change", true); render();
    assert(view.controller.checked.has("src/nested.txt")); onlySelected("-row-folder-src");
    emit(byId("-folder-src"), "on_change", false); render(); assert(!view.controller.checked.has("src/nested.txt"));
    onlySelected("-row-folder-src");
    key("down"); render(); onlySelected("-row-file-src/nested.txt");
    key("space"); render(); onlySelected("-row-file-src/nested.txt");
    assert(!view.controller.checked.has("src/nested.txt"));
    key("enter"); render(); assert(!view.controller.checked.has("src/nested.txt"));
    onlySelected("-row-file-src/nested.txt");
    emit(byId("-all"), "on_change", true); render(); assert.equal(view.controller.checked.size, 3);
    emit(byId("-all"), "on_change", false); render(); assert.equal(view.controller.checked.size, 0);
    emit(byId("-all"), "on_change", true); render(); assert.equal(view.controller.checked.size, 3);
    for (const state of ["busy", "loading"]) {
      view.controller[state] = true; render();
      const beforeLocked = [...view.controller.checked].sort();
      emit(byId("-row-file-tracked.txt"), "on_click"); render();
      key("enter"); key("space");
      assert.equal(byId("-check-tracked.txt").data.styles.disabled[0], true);
      assert.equal(byId("-check-tracked.txt").data.styles.tab_index[0], -1);
      emit(byId("-check-tracked.txt"), "on_change", false);
      assert.deepEqual([...view.controller.checked].sort(), beforeLocked, "locked inclusion must not change");
      view.controller[state] = false; render();
    }
    assert.equal(queries, beforeSelection, "all inclusion interactions must remain content-free");
    const many = Array.from({ length: 180 }, (_, i) => "many-" + String(i).padStart(3, "0") + ".txt");
    for (const path of many) await Bun.write(${JSON.stringify(first.cwd)} + "/" + path, "unselected fixture content\\n");
    await view.controller.refresh(); render();
    assert.deepEqual([...view.controller.checked].sort(), ["first-only.txt", "src/nested.txt", "tracked.txt"],
      "refresh must preserve explicit selections without including newly discovered files");
    emit(byId("-tree-y"), "on_size_change", { width: 640, height: 96 }); render();
    assert.equal(byId("-tree-y").data.children.length, 4, "only the measured visible window should build interactive rows");
    assert(!drawn.includes("many-179.txt") && !drawn.includes("tracked.txt"));
    view.handles.tree.focus(); key("end"); render();
    assert(drawn.includes("tracked.txt"), "End must reveal the offscreen final file");
    assert.equal(view.scrollTop[view.id + "-tree-y"], (view.rows().length - 4) * 24);
    assertTreeThumb();
    const beforeWheel = queries, highlighted = view.treeAt, endTop = view.scrollTop[view.id + "-tree-y"];
    assert(emit(byId("-tree-y"), "on_scroll_wheel", { delta: { x: 0, y: 48 } }));
    render(); assert.equal(view.scrollTop[view.id + "-tree-y"], endTop - 48);
    assert.equal(view.treeAt, highlighted, "wheel movement must not move keyboard selection");
    render(); assert.equal(view.scrollTop[view.id + "-tree-y"], endTop - 48, "selection must not snap the wheel back");
    assertTreeThumb();
    key("home"); render(); assert.equal(view.scrollTop[view.id + "-tree-y"], 0);
    assert(drawn.includes("first-only.txt") && !drawn.includes("tracked.txt"), "Home must reveal the first row");
    const wheel = byId("-tree-y");
    emit(wheel, "on_scroll_wheel", { delta: { x: 0, y: -48 } });
    emit(wheel, "on_scroll_wheel", { delta: { x: 0, y: -48 } });
    render(); assert.equal(view.scrollTop[view.id + "-tree-y"], 96, "trackpad events must accumulate before rendering");
    assertTreeThumb();
    assert(drawn.includes("many-003.txt") && !drawn.includes("first-only.txt"));
    const visibleBox = nodes.find(node => node.data.kind === "checkbox" && node.data.styles.id[0].includes("-check-many-"));
    const visiblePath = visibleBox.data.styles.id[0].split("-check-")[1];
    const included = view.controller.checked.has(visiblePath);
    emit(visibleBox, "on_change", !included); render();
    assert.equal(view.controller.checked.has(visiblePath), !included, "wheeled rows must retain working native checkboxes");
    onlySelected("-row-file-" + visiblePath);
    assert.equal(view.scrollTop[view.id + "-tree-y"], 96, "inclusion changes must preserve the wheel position");
    assert.equal(queries, beforeWheel, "wheel and keyboard navigation must remain content-free");
    const activeBeforeScrollbar = view.activeRow, checkedBeforeScrollbar = [...view.controller.checked].sort();
    const beforeScrollbarQueries = queries;
    byId("-tree-thumb").data.styles.track_focus[0].focus();
    assert(emit(byId("-tree-thumb"), "on_key_down", { key: "home" })); render(); assertTreeThumb();
    assert.equal(view.scrollTop[view.id + "-tree-y"], 0);
    assert(emit(byId("-tree-scrollbar"), "on_mouse_down", { local_position: { y: 95 } }));
    render(); assertTreeThumb(); assert.equal(view.scrollTop[view.id + "-tree-y"], 96, "track clicks must page down");
    assert(emit(byId("-tree-scrollbar"), "on_mouse_down", { local_position: { y: 0 } }));
    render(); assertTreeThumb(); assert.equal(view.scrollTop[view.id + "-tree-y"], 0, "track clicks must page up");
    emit(byId("-tree-scrollbar"), "on_mouse_down", { local_position: { y: 12 } });
    assert.equal(view.scrollTop[view.id + "-tree-y"], 0, "clicking within the thumb must not page");
    const track = byId("-tree-scrollbar");
    emit(track, "on_mouse_down", { local_position: { y: 95 } });
    emit(track, "on_mouse_down", { local_position: { y: 95 } });
    render(); assertTreeThumb();
    assert.equal(view.scrollTop[view.id + "-tree-y"], 192, "track clicks must accumulate between renders");
    emit(byId("-tree-thumb"), "on_key_down", { key: "home" }); render();
    const maxTreeTop = view.rows().length * 24 - 96;
    const travel = 96 - byId("-tree-thumb").data.styles.h[0];
    assert(emit(byId("-tree-thumb"), "on_mouse_down", { position: { y: 100 } }));
    assert(emit(byId(""), "on_mouse_move", { position: { y: 100 + travel / 2 } }));
    render(); assertTreeThumb();
    assert(Math.abs(view.scrollTop[view.id + "-tree-y"] - maxTreeTop / 2) < 1e-8,
      "dragging half the track must reveal the middle of the same ordinary list");
    emit(byId(""), "on_mouse_move", { position: { y: -100000 } }); render(); assertTreeThumb();
    assert.equal(view.scrollTop[view.id + "-tree-y"], 0, "dragging past the top must clamp");
    emit(byId(""), "on_mouse_move", { position: { y: 100000 } }); render(); assertTreeThumb();
    assert.equal(view.scrollTop[view.id + "-tree-y"], maxTreeTop, "dragging past the bottom must clamp");
    emit(byId(""), "on_mouse_up");
    emit(byId(""), "on_mouse_move", { position: { y: -100000 } });
    assert.equal(view.scrollTop[view.id + "-tree-y"], maxTreeTop, "releasing the thumb must end the drag");
    emit(byId("-tree-thumb"), "on_mouse_down", { position: { y: 100 } });
    emit(byId(""), "on_hover", false);
    emit(byId(""), "on_mouse_move", { position: { y: -100000 } });
    assert.equal(view.scrollTop[view.id + "-tree-y"], maxTreeTop, "leaving the native surface must end the drag");
    for (const [value, expected] of [["home", 0], ["down", 24], ["pagedown", 120], ["pageup", 24], ["up", 0], ["end", maxTreeTop]]) {
      assert(emit(byId("-tree-thumb"), "on_key_down", { key: value }));
      render(); assertTreeThumb(); assert.equal(view.scrollTop[view.id + "-tree-y"], expected);
    }
    zoom = 1.5;
    emit(byId("-tree-y"), "on_size_change", { width: 960, height: 144 }); render(); assertTreeThumb();
    emit(byId("-tree-thumb"), "on_key_down", { key: "home" }); render();
    emit(byId("-tree-y"), "on_scroll_wheel", { delta: { x: 0, y: -72 } }); render(); assertTreeThumb();
    assert.equal(view.scrollTop[view.id + "-tree-y"], 48, "wheel motion must normalize non-unit zoom");
    emit(byId("-tree-scrollbar"), "on_mouse_down", { local_position: { y: 143 } }); render(); assertTreeThumb();
    assert.equal(view.scrollTop[view.id + "-tree-y"], 144, "track clicks must normalize non-unit zoom");
    emit(byId("-tree-thumb"), "on_key_down", { key: "home" }); render();
    emit(byId("-tree-thumb"), "on_mouse_down", { position: { y: 200 } });
    emit(byId(""), "on_mouse_move", { position: { y: 200 + travel * zoom / 2 } }); render(); assertTreeThumb();
    assert(Math.abs(view.scrollTop[view.id + "-tree-y"] - maxTreeTop / 2) < 1e-8,
      "thumb dragging must normalize non-unit zoom");
    emit(byId("-tree-scrollbar"), "on_scroll_wheel", { delta: { x: 0, y: -72 } }); render(); assertTreeThumb();
    assert(Math.abs(view.scrollTop[view.id + "-tree-y"] - (maxTreeTop / 2 + 48)) < 1e-8,
      "wheel events over the scrollbar must update the same zoom-normalized offset");
    emit(byId(""), "on_mouse_up"); zoom = 1;
    emit(byId("-tree-y"), "on_size_change", { width: 640, height: 600 }); render(); assertTreeThumb();
    assert(byId("-tree-thumb").data.styles.h[0] > 24, "large viewports must grow the thumb proportionally");
    emit(byId("-tree-thumb"), "on_key_down", { key: "end" }); render();
    emit(byId("-tree-thumb"), "on_mouse_down", { position: { y: 100 } });
    emit(byId("-tree-y"), "on_size_change", { width: 640, height: 1000 }); render(); assertTreeThumb();
    assert.equal(view.scrollTop[view.id + "-tree-y"], view.rows().length * 24 - 1000,
      "growing the viewport must clamp the previous bottom offset");
    emit(byId(""), "on_mouse_move", { position: { y: -100000 } });
    assert.equal(view.scrollTop[view.id + "-tree-y"], view.rows().length * 24 - 1000,
      "resizing must cancel an obsolete thumb drag");
    emit(byId("-tree-y"), "on_size_change", { width: 640, height: view.rows().length * 24 + 24 });
    render(); assertTreeThumb();
    emit(byId("-tree-scrollbar"), "on_mouse_down", { local_position: { y: 1000 } });
    emit(byId("-tree-scrollbar"), "on_scroll_wheel", { delta: { x: 0, y: -1000 } });
    render(); assertTreeThumb();
    assert.equal(view.activeRow, activeBeforeScrollbar, "scrollbar input must not activate a different preview");
    assert.deepEqual([...view.controller.checked].sort(), checkedBeforeScrollbar, "scrollbar input must not change inclusion");
    assert.equal(queries, beforeScrollbarQueries, "scrollbar input and resizing must remain content-free");
    assert.equal(nodes.find(node => node.data.kind === "horizontal-scrollbar").data.styles.scroll_target[0], view.id + "-tree-x");
    emit(byId("-tree-y"), "on_size_change", { width: 640, height: 96 }); render(); assertTreeThumb();
    emit(byId("-tree-thumb"), "on_key_down", { key: "end" }); render(); assertTreeThumb();
    emit(byId("-tree-thumb"), "on_mouse_down", { position: { y: 100 } });
    for (const path of many) unlinkSync(${JSON.stringify(first.cwd)} + "/" + path);
    await view.controller.refresh(); render();
    assert.equal(view.activeRow, null, "removing the active row must clear its highlight");
    assertTreeThumb();
    assert.equal(view.scrollTop[view.id + "-tree-y"], 0, "refreshing after content shrink must clamp the shared offset");
    emit(byId(""), "on_mouse_move", { position: { y: 100000 } });
    assert.equal(view.scrollTop[view.id + "-tree-y"], 0, "content shrink must cancel an obsolete thumb drag");
    emit(byId("-tree-y"), "on_size_change", { width: 1440, height: 240 }); render();
    assertTreeThumb();
    const initialQueries = queries;
    for (let i = 0; i < 12; i++) { render(); await tick(); }
    emit(byId("-row-file-tracked.txt"), "on_click"); render(); onlySelected("-row-file-tracked.txt");
    assert.equal(queries, initialQueries, "stable focus must not poll Git");
    assert.equal(contentReads, 0, "normal mode stays content-free even at width 1440");
    const includedBeforeWide = [...view.controller.checked].sort(), beforeWideNotify = notifications;
    work.hidden = true; await tick(); render();
    assert(notifications > beforeWideNotify, "expanding without resizing must notify the native surface");
    assert.equal(byId("-wide").data.kind, "h_flex");
    const [wideLeft, wideRight] = byId("-wide").data.children;
    assert.equal(wideLeft.data.kind, "v_flex"); assert.equal(wideRight, byId("-preview"));
    assert(wideLeft.data.styles.w[0] <= 480 && wideLeft.data.styles.w[0] <= view.width * 0.5);
    assert.deepEqual(wideLeft.data.styles.min_h, [0]); assert.deepEqual(wideRight.data.styles.min_w, [0]);
    assert(wideLeft.data.children.at(-1).data.children.some(node => node.data.kind === "textarea"));
    assert(drawn.includes("base") && drawn.includes("first native edit"));
    assert(!drawn.includes("-base") && !drawn.includes("+first native edit"), "source panes must omit unified diff prefixes");
    assert(drawn.includes("Old · HEAD") && drawn.includes("New · Working tree"));
    const previewChrome = byId("-preview").data.children.slice(0, 2).flatMap(textOf);
    assert(!previewChrome.includes("Read-only"), "read-only badge must be absent");
    const previewChildren = byId("-preview").data.children.slice(0, -1);
    assert(!previewChildren.some(node => textOf(node).some(text => ["↔ Modified", "+ Added", "− Removed"].includes(text))),
      "change legend must be absent");
    assert(byId("-preview").data.styles.accessibility_label[0].includes("Read-only split diff"));
    assert(sourceText("left").includes("base") && !sourceText("left").includes("first native edit"));
    assert(sourceText("right").includes("first native edit") && !sourceText("right").includes("base"));
    assert(nodes.some(node => node.data.styles.id?.[0] === view.id + "-diff-block-0"), "replacement must link both changed regions");
    const changedRow = byId("-diff-row-1");
    assert.equal(changedRow.data.children[0].data.styles.bg[0], "#4477dd40");
    assert.equal(changedRow.data.children[2].data.styles.bg[0], "#4477dd40");
    for (const pane of [changedRow.data.children[0], changedRow.data.children[2]]) {
      const gutterText = textOf(pane);
      assert(gutterText.includes("1"), "line numbers must remain visible");
      assert(!gutterText.some(text => ["↔", "+", "−"].includes(text)), "gutter change symbols must be absent");
    }
    assert(nodes.some(node => node.data.kind === "painted-path"), "linked changes must produce native path elements");
    assertReadableChange(1, ["left", "right"], "ansi4");
    assert.deepEqual([...view.controller.checked].sort(), includedBeforeWide, "expansion must not change inclusion");
    assert.equal(nodes.filter(node => node.data.kind === "horizontal-scrollbar").length, 3);
    assert.equal(nodes.filter(node => node.data.kind === "virtual-list").length, 0);
    const readsAfterWide = contentReads;
    for (let i = 0; i < 3; i++) { render(); await tick(); }
    assert.equal(contentReads, readsAfterWide, "stable expanded preview must not poll content");
    const longLine = "long source " + "x".repeat(900);
    const scrollFixture = [longLine, ...Array.from({ length: 19 }, (_, i) => "source line " + i)];
    await Bun.write(${JSON.stringify(first.cwd)} + "/tracked.txt", scrollFixture.join("\\n") + "\\n");
    await view.controller.refresh(); await settle(); render();
    assert(sourceText("right").includes(longLine), "long source lines must retain their text");
    assert(!sourceText("left").includes(longLine));
    const horizontalTargets = nodes.filter(node => node.data.kind === "horizontal-scrollbar").map(node => node.data.styles.scroll_target[0]);
    assert(horizontalTargets.includes(view.id + "-diff-left-x") && horizontalTargets.includes(view.id + "-diff-right-x"));
    for (const side of ["left", "right"]) {
      const scroller = byId("-diff-" + side + "-x");
      assert.deepEqual(scroller.data.styles.overflow_x_scroll, [], "long lines need native horizontal scrolling");
      assert.equal(scroller.data.styles.overflow_y_scroll, undefined, "source panes must not scroll vertically independently");
      assert.deepEqual(scroller.data.parent.data.styles.flex_1, []);
      assert.deepEqual(scroller.data.parent.data.styles.min_w, [0], "both source panes need equal shrinkable constraints");
      assert.equal(scroller.data.parent.data.styles.w, undefined);
      assert(sourceRows(side).every(node => Array.isArray(node.data.styles.whitespace_nowrap)), "source rows must not wrap");
    }
    const capture = byId("-diff-wheel"), diffList = byId("-diff-y");
    assert.equal(capture.data.parent, diffList, "wheel capture must stay inside the content viewport");
    assert.equal(diffList.data.children.at(-1), capture, "wheel capture must be the topmost content child");
    assert.deepEqual(capture.data.styles.absolute, []); assert.deepEqual(capture.data.styles.inset_0, []);
    assert.equal(capture.data.styles.overflow_x_scroll, undefined);
    for (const bar of nodes.filter(node => node.data.kind === "horizontal-scrollbar")) {
      let ancestor = bar;
      while (ancestor) {
        assert.notEqual(ancestor, capture, "manual horizontal scrollbar targets must remain outside wheel capture");
        assert.notEqual(ancestor, diffList, "horizontal scrollbars must stay outside the content viewport");
        ancestor = ancestor.data.parent;
      }
    }
    emit(byId("-diff-y"), "on_size_change", { width: 900, height: 40 }); render();
    assert(sourceRows("left").length <= 3 && sourceRows("right").length <= 3,
      "source panes must build only the measured ordinary-render window");
    const beforeDiagonal = notifications;
    const diagonal = Object.freeze({ delta: Object.freeze({ x: -73, y: -20 }) });
    assert(emit(byId("-diff-wheel"), "on_scroll_wheel", diagonal), "capture must stop wheel propagation");
    assert.equal(notifications, beforeDiagonal + 1, "one diagonal wheel event must update vertical scroll exactly once");
    render(); assert.equal(view.scrollTop[view.id + "-diff-y"], 20);
    const beforeHorizontal = notifications;
    assert(emit(byId("-diff-wheel"), "on_scroll_wheel", { delta: { x: -73, y: 0 } }));
    assert.equal(view.scrollTop[view.id + "-diff-y"], 20, "horizontal-only wheel must not move vertically");
    assert.equal(notifications, beforeHorizontal, "horizontal-only wheel must not trigger a vertical update");
    const alignedRows = () => {
      for (const side of ["left", "right"]) {
        for (const node of sourceRows(side)) {
          const index = Number(node.data.styles.id[0].split("-row-").at(-1));
          assert.equal(node.data.styles.top[0], index * 20 - view.scrollTop[view.id + "-diff-y"],
            "both panes must use the same vertical offset, including padded replacements");
        }
      }
    };
    alignedRows();
    emit(byId("-diff-wheel"), "on_scroll_wheel", { delta: { x: 50, y: -20 } });
    emit(byId("-diff-wheel"), "on_scroll_wheel", { delta: { x: -50, y: -20 } }); render();
    assert.equal(view.scrollTop[view.id + "-diff-y"], 60, "shared vertical wheel events must accumulate between renders");
    alignedRows();
    view.handles.diff.focus();
    const diffKeys = nodes.find(node => node.data.styles.track_focus?.[0] === view.handles.diff);
    emit(diffKeys, "on_key_down", { key: "end" }); render();
    assert(view.scrollTop[view.id + "-diff-y"] > 20, "keyboard users must scroll the read-only diff");
    alignedRows();
    const endDiffTop = view.scrollTop[view.id + "-diff-y"];
    const beforeEndWheel = notifications;
    assert(emit(byId("-diff-wheel"), "on_scroll_wheel", { delta: { x: 90, y: -100000 } }));
    assert.equal(view.scrollTop[view.id + "-diff-y"], endDiffTop, "wheel must clamp at the bottom");
    assert.equal(notifications, beforeEndWheel, "bounded wheel must not issue redundant updates");
    const currentDiffKeys = () => nodes.find(node => node.data.styles.track_focus?.[0] === view.handles.diff);
    emit(currentDiffKeys(), "on_key_down", { key: "home" }); render();
    assert.equal(view.scrollTop[view.id + "-diff-y"], 0); alignedRows();
    const beforeStartWheel = notifications;
    assert(emit(byId("-diff-wheel"), "on_scroll_wheel", { delta: { x: -90, y: 100000 } }));
    assert.equal(view.scrollTop[view.id + "-diff-y"], 0, "wheel must clamp at the top");
    assert.equal(notifications, beforeStartWheel);
    emit(currentDiffKeys(), "on_key_down", { key: "pagedown" }); render();
    assert.equal(view.scrollTop[view.id + "-diff-y"], 40); alignedRows();
    emit(currentDiffKeys(), "on_key_down", { key: "pageup" }); render();
    assert.equal(view.scrollTop[view.id + "-diff-y"], 0); alignedRows();
    emit(currentDiffKeys(), "on_key_down", { key: "down" }); render();
    assert.equal(view.scrollTop[view.id + "-diff-y"], 20); alignedRows();
    emit(currentDiffKeys(), "on_key_down", { key: "up" }); render();
    assert.equal(view.scrollTop[view.id + "-diff-y"], 0); alignedRows();
    emit(currentDiffKeys(), "on_key_down", { key: "end" }); render();
    assert.equal(view.scrollTop[view.id + "-diff-y"], endDiffTop); alignedRows();
    emit(byId("-diff-y"), "on_size_change", { width: 900, height: 600 });
    unlinkSync(${JSON.stringify(first.cwd)} + "/tracked.txt");
    await view.controller.refresh(); await settle(); render();
    assert(sourceText("left").includes("base") && !sourceText("right").includes("base"), "deletions belong only in the old pane");
    const deletedRow = byId("-diff-row-1");
    assert.equal(deletedRow.data.children[0].data.styles.bg[0], "#aa111140");
    assert.equal(deletedRow.data.children[2].data.styles.bg, undefined, "missing new source must not receive a change fill");
    assert(sourceText("right").every(text => text === ""), "deleted files must leave the new source side blank");
    assert(nodes.some(node => /remov|delet/i.test(node.data.styles.accessibility_label?.[0] ?? "")),
      "deletion highlighting must have a non-color description");
    assertReadableChange(1, ["left"], "ansi1");
    await Bun.write(${JSON.stringify(first.cwd)} + "/tracked.txt", "first native edit\\n");
    await view.controller.refresh(); await settle(); render();
    view.handles.tree.focus(); render();
    key("home"); await settle(); render();
    assert(drawn.includes("Select a changed file to preview its diff."), "folder navigation clears preview consistently");
    key("down"); await settle(); render();
    assert(drawn.includes("nested private content") && !drawn.includes("+nested private content"));
    assert(sourceText("right").includes("nested private content") && !sourceText("left").includes("nested private content"));
    const addedRow = byId("-diff-row-1");
    assert.equal(addedRow.data.children[0].data.styles.bg, undefined, "missing old source must not receive a change fill");
    assert.equal(addedRow.data.children[2].data.styles.bg[0], "#11aa1140");
    assert(sourceText("left").every(text => text === ""), "added files must leave the old source side blank");
    assert(nodes.some(node => /add/i.test(node.data.styles.accessibility_label?.[0] ?? "")),
      "addition highlighting must have a non-color description");
    assertReadableChange(1, ["right"], "ansi2");
    assert.deepEqual([...view.controller.checked].sort(), includedBeforeWide, "arrows preview files without checking them");
    emit(byId("-check-tracked.txt"), "on_change", true); await settle(); render();
    assert(drawn.includes("first native edit"), "checkbox activation selects that file for preview");
    key("end"); await settle(); render();
    const beforeSpace = view.controller.checked.has("tracked.txt");
    key("space"); await settle(); render();
    assert.equal(view.controller.checked.has("tracked.txt"), beforeSpace); assert(drawn.includes("first native edit"));
    key("enter"); await settle(); render();
    assert.equal(view.controller.checked.has("tracked.txt"), beforeSpace); assert(drawn.includes("first native edit"));

    // Refresh must discard the same selected path's old content immediately.
    await Bun.write(${JSON.stringify(first.cwd)} + "/tracked.txt", "refreshed native edit\\n");
    const freshContent = view.controller.refresh();
    assert.equal(view.preview, null, "refresh invalidates content before status returns");
    await freshContent; await settle(); render();
    assert(drawn.includes("refreshed native edit") && !drawn.includes("first native edit"));
    await Bun.write(${JSON.stringify(first.cwd)} + "/tracked.txt", "first native edit\\n");
    await view.controller.refresh(); await settle(); render();

    const releasePreview = () => { assert(heldPreview, "expected a pending content read"); const release = heldPreview; heldPreview = null; release(); };
    // Completion must redraw through the live spawned context after the timer returns.
    work.hidden = false; await tick();
    holdPreview = true; work.hidden = true;
    const successfulRead = tick();
    assert(heldPreview); render(); assert(drawn.includes("Loading diff…"));
    const beforeSuccessNotify = spawnedNotifications, beforeSuccessInvalid = invalidNotifications;
    releasePreview(); await successfulRead;
    assert.equal(spawnedNotifications, beforeSuccessNotify + 1, "completed preview must notify without another interaction");
    assert.equal(invalidNotifications, beforeSuccessInvalid, "completed preview must not notify through an expired timer context");
    render(); assert(drawn.includes("first native edit"));

    // A read that finishes after collapse cannot repopulate the preview.
    work.hidden = false; await tick(); render();
    holdPreview = true; work.hidden = true;
    const collapsingRead = tick();
    assert(heldPreview); render(); assert(drawn.includes("Loading diff…"));
    work.hidden = false; render();
    releasePreview(); await collapsingRead; await flush(); render();
    assert.equal(view.preview, null); assert(!nodes.some(node => node.data.styles.id?.[0] === view.id + "-preview"));
    const collapsedReads = contentReads; await tick();
    assert.equal(contentReads, collapsedReads);
    work.hidden = true; await tick(); render();
    assert(contentReads > collapsedReads && drawn.includes("first native edit"), "re-expansion loads fresh content");

    // An older file's completion cannot replace the newly active file.
    holdPreview = true; await view.controller.refresh(); assert(heldPreview);
    const inclusionBeforeSwitch = [...view.controller.checked].sort();
    emit(byId("-row-file-first-only.txt"), "on_click");
    await pending.at(-1);
    const beforeStaleNotify = notifications, beforeStaleReads = contentReads;
    releasePreview(); await settle();
    assert.equal(notifications, beforeStaleNotify, "stale selection completion must not notify");
    assert.equal(contentReads, beforeStaleReads, "stale selection completion must not start another read");
    render();
    assert(drawn.includes("first-only content") && !drawn.includes("first native edit"));
    assert.equal(view.previewRequest.file.path, "first-only.txt");
    assert.deepEqual([...view.controller.checked].sort(), inclusionBeforeSwitch,
      "switching the selected preview must not change inclusion");
    for (let i = 0; i < 3; i++) {
      emit(byId("-row-file-first-only.txt"), "on_click"); await settle(); render();
      assert.deepEqual([...view.controller.checked].sort(), inclusionBeforeSwitch,
        "repeated preview clicks must preserve both checked and unchecked files");
    }
    for (const hide of ["panel", "page"]) {
      const beforeHide = contentReads;
      if (hide === "panel") panel.hidden = true; else panelBody.active = "graph";
      await tick(); render(); assert.equal(view.preview, null);
      assert.equal(contentReads, beforeHide, "hidden pages must not read file content");
      if (hide === "panel") panel.hidden = false; else panelBody.active = "changes";
      await tick(); render(); assert(contentReads > beforeHide, "returning to Changes must reload");
    }

    // Preview failures stay local. Refresh can recover without replacing the draft.
    work.hidden = false; await tick(); failPreview = true; holdPreview = true; work.hidden = true;
    const failingRead = tick();
    assert(heldPreview); render(); assert(drawn.includes("Loading diff…"));
    const beforeErrorNotify = spawnedNotifications, beforeErrorInvalid = invalidNotifications;
    releasePreview(); await failingRead;
    assert.equal(spawnedNotifications, beforeErrorNotify + 1, "preview error must notify without another interaction");
    assert.equal(invalidNotifications, beforeErrorInvalid, "preview error must not notify through an expired timer context");
    render();
    assert(drawn.some(text => text.includes("Preview fixture failure")));
    assert.equal(view.controller.error, null); assert.equal(view.controller.draft().message, "Draft from A");
    emit(byId("-refresh"), "on_click"); await settle(); render();
    assert(drawn.includes("first-only content")); assert.equal(view.previewError, null);

    // A live context guard rejects late content before the next repository loads.
    holdPreview = true; await view.controller.refresh(); assert(heldPreview);
    choose("b"); render(); releasePreview(); await settle(); await flush(); render();
    assert.equal(view.controller.snapshot.space, "b"); assert.equal(view.preview, null);
    assert(!drawn.includes("first-only content") && !drawn.includes("first native edit"));
    assert(drawn.includes("Select a changed file to preview its diff."));
    choose("a"); render(); await flush(); render();
    work.hidden = false; await tick(); render();
    view.controller.error = "Old context error"; choose("b");
    const beforeSwitch = queries, beforeWrites = view.messageState.writes.length;
    render();
    assert.equal(queries, beforeSwitch); assert.equal(view.messageState.writes.length, beforeWrites);
    assert.equal(view.controller.snapshot, null); assert.equal(view.controller.checked.size, 0);
    assert.equal(view.activeRow, null, "context transitions must clear the active row");
    assert(!drawn.includes("first-only.txt") && !drawn.includes("Old context error"));
    await flush(); render();
    assert.equal(view.controller.snapshot.space, "b"); assert.equal(view.messageState.value(), "");
    assert(drawn.includes("second-only.txt") && drawn.includes("tracked.txt")); assert(!drawn.includes("second native edit"));
    assert.notEqual(byId("-row-file-tracked.txt").data.styles.bg?.[0], currentTheme.foreground + "1f", "matching paths in another context must not inherit a highlight");
    choose("c"); render(); await flush();
    assert.equal(view.controller.snapshot.space, "c");
    assert.equal(view.messageState.value(), "Draft from A", "draft scope remains machine/repository");
    choose("a"); const beforeSameRepo = queries; render(); await flush();
    assert.equal(view.controller.snapshot.space, "a"); assert(queries > beforeSameRepo, "another space must reload");
    const stableQueries = queries;
    for (let i = 0; i < 12; i++) { render(); await tick(); }
    assert.equal(queries, stableQueries);
    render(); emit(byId("-refresh"), "on_click"); await settle();
    assert(queries > stableQueries, "manual Refresh must read Git");
    render(); assert.equal(view.controller.checked.size, 0, "returning to a context must require fresh explicit selections");
    emit(byId("-check-tracked.txt"), "on_change", true); render();
    assert.deepEqual([...view.controller.checked], ["tracked.txt"]);
    view.messageState.text = "Native selected commit";
    view.messageState.events.get("change")({}, cx); render();
    emit(byId("-commit"), "on_click"); await settle(); render();
    assert.equal(view.controller.error, null);
    assert(drawn.includes("first-only.txt") && drawn.includes("nested.txt") && !drawn.includes("tracked.txt"));
    assert.equal(view.messageState.value(), "");
    choose("b"); render(); await flush(); render();
    work.hidden = true; await tick(); render();
    holdPreview = true; emit(byId("-row-file-tracked.txt"), "on_click"); assert(heldPreview);
    choose("a"); render();
    const beforeClose = queries; view.close(); const beforeCloseNotify = notifications;
    releasePreview(); await settle(); await flush(); await tick();
    assert.equal(notifications, beforeCloseNotify, "closed views must not notify on late completion");
    assert.equal(view.preview, null, "closed views must reject late preview results");
    assert.equal(queries, beforeClose, "closed view must cancel pending context work");
    assert(repeat.every(timer => timer.cancelled));
    console.log("Changes native tree and scheduling passed");
  `;
  const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
  expect(stdout).toContain("Changes native tree and scheduling passed");
  expect(must(first.cwd, "show", "HEAD:tracked.txt")).toBe("first native edit\n");
  expect(git(first.cwd, "show", "HEAD:first-only.txt").code).not.toBe(0);
  expect(readFileSync(join(first.cwd, "first-only.txt"), "utf8")).toBe("first-only content\n");
  expect(readFileSync(join(first.cwd, "src", "nested.txt"), "utf8")).toBe("nested private content\n");
}, 30_000);
