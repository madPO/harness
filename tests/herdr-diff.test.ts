import { describe, expect, test } from "bun:test";
import { parsePreview, PREVIEW_LIMITS, splitPreview } from "../herdr/mods/madpo-changes/preview.js";

describe("Changes side-by-side preview calculations", () => {
  test("aligns unequal replacements and preserves independent line numbers after padding", () => {
    const split = splitPreview(parsePreview("@@ -4,4 +8,3 @@\n before\n-old first\n-old second\n+new only\n after\n"));
    expect(split.rows[0]).toMatchObject({ kind: "hunk", text: "@@ -4,4 +8,3 @@", block: null });
    expect(split.rows.slice(1)).toEqual([
      { kind: "context", left: { number: 4, text: "before" }, right: { number: 8, text: "before" }, block: null },
      { kind: "change", left: { number: 5, text: "old first" }, right: { number: 9, text: "new only" }, block: 0 },
      { kind: "change", left: { number: 6, text: "old second" }, right: null, block: 0 },
      { kind: "context", left: { number: 7, text: "after" }, right: { number: 10, text: "after" }, block: null },
    ]);
    expect(split.blocks).toEqual([{ kind: "change", start: 2, oldCount: 2, newCount: 1 }]);
  });

  test("pads the old side when a replacement contains more new lines", () => {
    const split = splitPreview(parsePreview("@@ -2 +7,3 @@\n-old\n+new first\n+new second\n+new third\n"));
    expect(split.rows.slice(1)).toEqual([
      { kind: "change", left: { number: 2, text: "old" }, right: { number: 7, text: "new first" }, block: 0 },
      { kind: "change", left: null, right: { number: 8, text: "new second" }, block: 0 },
      { kind: "change", left: null, right: { number: 9, text: "new third" }, block: 0 },
    ]);
    expect(split.blocks).toEqual([{ kind: "change", start: 1, oldCount: 1, newCount: 3 }]);
  });

  test("keeps an added file entirely in the new pane", () => {
    const split = splitPreview(parsePreview("diff --git a/new b/new\nnew file mode 100644\n--- /dev/null\n+++ b/new\n@@ -0,0 +1,2 @@\n+first\n+second\n"));
    expect(split.rows.slice(1)).toEqual([
      { kind: "add", left: null, right: { number: 1, text: "first" }, block: 0 },
      { kind: "add", left: null, right: { number: 2, text: "second" }, block: 0 },
    ]);
    expect(split.blocks).toEqual([{ kind: "add", start: 1, oldCount: 0, newCount: 2 }]);
  });

  test("keeps a deleted file entirely in the old pane", () => {
    const split = splitPreview(parsePreview("diff --git a/old b/old\ndeleted file mode 100644\n--- a/old\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-first\n-second\n"));
    expect(split.rows.slice(1)).toEqual([
      { kind: "remove", left: { number: 1, text: "first" }, right: null, block: 0 },
      { kind: "remove", left: { number: 2, text: "second" }, right: null, block: 0 },
    ]);
    expect(split.blocks).toEqual([{ kind: "remove", start: 1, oldCount: 2, newCount: 0 }]);
  });

  test("separates insertion and deletion blocks at unchanged context", () => {
    const split = splitPreview(parsePreview("@@ -3,3 +3,3 @@\n first\n-gone\n kept\n+inserted\n"));
    expect(split.rows.slice(1)).toEqual([
      { kind: "context", left: { number: 3, text: "first" }, right: { number: 3, text: "first" }, block: null },
      { kind: "remove", left: { number: 4, text: "gone" }, right: null, block: 0 },
      { kind: "context", left: { number: 5, text: "kept" }, right: { number: 4, text: "kept" }, block: null },
      { kind: "add", left: null, right: { number: 5, text: "inserted" }, block: 1 },
    ]);
    expect(split.blocks).toEqual([
      { kind: "remove", start: 2, oldCount: 1, newCount: 0 },
      { kind: "add", start: 4, oldCount: 0, newCount: 1 },
    ]);
  });

  test("retains hunk boundaries and never pairs changes across separate hunks", () => {
    const split = splitPreview(parsePreview("@@ -1 +1,0 @@\n-first\n@@ -20,0 +30 @@\n+later\n"));
    expect(split.rows.map((row) => row.kind)).toEqual(["hunk", "remove", "hunk", "add"]);
    expect(split.rows[0].text).toBe("@@ -1 +1,0 @@");
    expect(split.rows[2].text).toBe("@@ -20,0 +30 @@");
    expect(split.rows[1]).toMatchObject({ left: { number: 1, text: "first" }, right: null, block: 0 });
    expect(split.rows[3]).toMatchObject({ left: null, right: { number: 30, text: "later" }, block: 1 });
    expect(split.blocks).toEqual([
      { kind: "remove", start: 1, oldCount: 1, newCount: 0 },
      { kind: "add", start: 3, oldCount: 0, newCount: 1 },
    ]);
  });

  test("ignores no-newline markers without splitting a replacement or advancing source numbers", () => {
    const split = splitPreview(parsePreview("@@ -6,2 +9,2 @@\n-old\n\\ No newline at end of file\n+new\n\\ No newline at end of file\n same\n"));
    expect(split.rows.slice(1)).toEqual([
      { kind: "change", left: { number: 6, text: "old" }, right: { number: 9, text: "new" }, block: 0 },
      { kind: "context", left: { number: 7, text: "same" }, right: { number: 10, text: "same" }, block: null },
    ]);
    expect(split.blocks).toEqual([{ kind: "change", start: 1, oldCount: 1, newCount: 1 }]);
  });

  test("excludes metadata but preserves metadata-like source and exactly one removed diff prefix", () => {
    const preview = parsePreview("diff --git a/a b/a\nindex 123..456 100644\n--- a/a\n+++ b/a\n@@ -1,4 +1,4 @@\n--- old source\n+++ new source\n Binary files a/a and b/a differ\n GIT binary patch\n  indented\n");
    const split = splitPreview(preview);
    expect(preview.state).toBe("ready");
    expect(split.rows).toHaveLength(5);
    expect(split.rows[1]).toMatchObject({ left: { text: "-- old source" }, right: { text: "++ new source" } });
    expect(split.rows.slice(2).map((row) => [row.left?.text, row.right?.text])).toEqual([
      ["Binary files a/a and b/a differ", "Binary files a/a and b/a differ"],
      ["GIT binary patch", "GIT binary patch"],
      [" indented", " indented"],
    ]);
    expect(split.rows.some((row) => row.left?.text === "--- a/a" || row.right?.text === "+++ b/a")).toBe(false);
  });

  test("does not mistake the next file's headers for source after a completed hunk", () => {
    const split = splitPreview(parsePreview("diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old a\n+new a\ndiff --git a/b b/b\n--- a/b\n+++ b/b\n@@ -8 +9 @@\n-old b\n+new b\n"));
    expect(split.rows.map((row) => row.kind)).toEqual(["hunk", "change", "hunk", "change"]);
    expect(split.rows[1]).toMatchObject({ left: { number: 1, text: "old a" }, right: { number: 1, text: "new a" } });
    expect(split.rows[3]).toMatchObject({ left: { number: 8, text: "old b" }, right: { number: 9, text: "new b" } });
    expect(split.blocks).toEqual([
      { kind: "change", start: 1, oldCount: 1, newCount: 1 },
      { kind: "change", start: 3, oldCount: 1, newCount: 1 },
    ]);
  });

  test("distinguishes an empty source line from a padded missing side", () => {
    const split = splitPreview(parsePreview("@@ -0,0 +1 @@\n+\n"));
    expect(split.rows[1]).toEqual({ kind: "add", left: null, right: { number: 1, text: "" }, block: 0 });
    expect(split.blocks).toEqual([{ kind: "add", start: 1, oldCount: 0, newCount: 1 }]);
  });

  test("keeps empty and binary states on Preview without inventing split source rows", () => {
    for (const [text, state] of [["", "empty"], ["Binary files a/a and b/a differ\n", "binary"], ["GIT binary patch\n", "binary"]] as const) {
      const preview = parsePreview(text);
      expect(preview.state).toBe(state);
      expect(splitPreview(preview)).toEqual({ rows: [], blocks: [] });
      expect(preview.state).toBe(state);
    }
  });

  test("retains parser limits and notices without mutating legacy preview rows", () => {
    const preview = parsePreview("diff --git a/a b/a\n@@ -0,0 +1,4001 @@\n+" + "\t".repeat(2100) + "\n" + "+more\n".repeat(4000));
    const original = JSON.stringify(preview);
    const split = splitPreview(preview);
    expect(preview.rows).toHaveLength(PREVIEW_LIMITS.rows);
    expect(preview.notice).toContain("3,000 rows");
    expect(preview.notice).toContain("2,000 characters");
    expect(split.rows).toHaveLength(PREVIEW_LIMITS.rows - 1);
    expect(split.rows.every((row) => row.left === null)).toBe(true);
    expect(split.rows[1].right?.text.length).toBeLessThanOrEqual(PREVIEW_LIMITS.line - 1);
    expect(split.rows[1].right?.text.endsWith("…")).toBe(true);
    expect(split.blocks).toEqual([{ kind: "add", start: 1, oldCount: 0, newCount: PREVIEW_LIMITS.rows - 2 }]);
    expect(JSON.stringify(preview)).toBe(original);
    expect(splitPreview(preview)).toEqual(split);
  });
});
