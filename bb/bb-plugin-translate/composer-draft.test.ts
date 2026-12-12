import { describe, expect, it } from "vitest";
import type { ComposerDraft, ComposerMention } from "@get-bb/plugin-sdk/app";
import { draftTranslationProblem, planDraftTranslation, rebuildTranslatedDraft, sameDraft } from "./composer-draft";

// Keep each union variant explicit so metadata preservation stays observable.
const mentions: ComposerMention[] = [
  { kind: "thread", label: "@thread", threadId: "thread-1", projectId: "project-1", from: 0, to: 7 },
  { kind: "project", label: "@project", projectId: "project-2", from: 0, to: 8 },
  { kind: "section", label: "@section", sectionId: "section-1", from: 0, to: 8 },
  { kind: "path", label: "@file", path: "src/🐈.ts", source: "workspace", entryKind: "file", from: 0, to: 5 },
  { kind: "command", label: "/skill", name: "skill", trigger: "/", source: "skill", origin: "user", argumentHint: "file", from: 0, to: 6 },
  { kind: "attachment", label: "@image", path: "uploads/image.png", from: 0, to: 6 },
  { kind: "plugin", label: "@🐈", pluginId: "other-plugin", provider: "items", id: "item-1", icon: "File", from: 0, to: 3 },
];

function allMentionsDraft(): ComposerDraft {
  let text = "  Привет 🐈\n";
  const pills = mentions.map((mention) => {
    const from = text.length;
    text += mention.label + " \t ";
    return { ...mention, from, to: from + mention.label.length };
  });
  text += "мир  \n";
  return { text, mentions: pills };
}

describe("structured draft translation", () => {
  it("requests only prose while retaining all mention metadata, whitespace, and UTF-16 offsets", () => {
    const draft = allMentionsDraft();
    const plan = planDraftTranslation(draft);
    expect(plan.requests).toEqual(["Привет 🐈", "мир"]);
    const translated = rebuildTranslatedDraft(plan, ["  Hello 🌍🌍  ", "world"]);
    expect(translated.text).toBe("  Hello 🌍🌍\n" + mentions.map((mention) => mention.label + " \t ").join("") + "world  \n");
    for (const [index, mention] of translated.mentions.entries()) {
      const original = draft.mentions[index]!;
      expect(mention).toEqual({ ...original, from: original.from + 1, to: original.to + 1 });
      expect(translated.text.slice(mention.from, mention.to)).toBe(original.label);
    }
    expect(draft).toEqual(allMentionsDraft());
  });

  it("keeps exact pill text even when the displayed label differs", () => {
    const draft = { text: "Hi @actual!", mentions: [{ ...mentions[0]!, label: "Different label", from: 3, to: 10 }] };
    const plan = planDraftTranslation(draft);
    expect(plan.requests).toEqual(["Hi", "!"]);
    expect(rebuildTranslatedDraft(plan, ["Bonjour", "!"])).toEqual({
      text: "Bonjour @actual!",
      mentions: [{ ...draft.mentions[0]!, from: 8, to: 15 }],
    });
  });

  it("guards the complete mention metadata rather than text, labels, or ranges alone", () => {
    const draft = allMentionsDraft();
    expect(sameDraft(draft, { ...draft, mentions: draft.mentions.map((mention) => ({ ...mention })) })).toBe(true);
    expect(sameDraft(draft, { ...draft, text: draft.text + "!" })).toBe(false);
    for (let index = 0; index < draft.mentions.length; index++) {
      const changed = draft.mentions.map((mention, position) => position === index ? { ...mention, label: "Changed" } : mention);
      expect(sameDraft(draft, { ...draft, mentions: changed })).toBe(false);
    }
    const plugin = draft.mentions.at(-1)!;
    expect(sameDraft(draft, { ...draft, mentions: [...draft.mentions.slice(0, -1), { ...plugin, icon: null } as ComposerMention] })).toBe(false);
    expect(sameDraft({ text: "@thread", mentions: [mentions[0]!] }, {
      text: "@thread", mentions: [{ ...mentions[0]!, projectId: undefined } as ComposerMention],
    })).toBe(false);
  });

  it("ignores attachments when comparing text replacements", () => {
    const draft = { text: "Hello", mentions: [] };
    expect(sameDraft({ ...draft, attachments: [] } as ComposerDraft, {
      ...draft, attachments: [{ type: "localFile", path: "new.txt", name: "new.txt" }],
    } as ComposerDraft)).toBe(true);
  });

  it.each(["", " \n\t ", "@thread"])("does not translate empty, whitespace, or mention-only drafts: %j", (text) => {
    const draft = { text, mentions: text === "@thread" ? [mentions[0]!] : [] };
    expect(planDraftTranslation(draft).requests).toEqual([]);
    expect(draftTranslationProblem(draft)).toBe("Add text outside mentions to translate your draft.");
  });

  it("enforces the complete draft limit in UTF-16, including mention substrings and whitespace", () => {
    expect(draftTranslationProblem({ text: "🐈".repeat(2500), mentions: [] })).toBeNull();
    expect(draftTranslationProblem({ text: "🐈".repeat(2500) + " ", mentions: [] })).toContain("5,001");
    expect(draftTranslationProblem({ text: " ".repeat(5001), mentions: [] })).toContain("5,001");
  });
});
