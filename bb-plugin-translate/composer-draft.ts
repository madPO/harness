import type { ComposerDraft, ComposerMention } from "@get-bb/plugin-sdk/app";
import { MAX_TEXT_LENGTH } from "./languages";

type DraftPart = { text: string; mention?: ComposerMention; request?: string; leading?: string; trailing?: string };
export type DraftTranslationPlan = { parts: readonly DraftPart[]; requests: readonly string[] };

/** Attachments intentionally don't participate in text replacement guards. */
export function sameDraft(left: ComposerDraft, right: ComposerDraft): boolean {
  if (left.text !== right.text || left.mentions.length !== right.mentions.length) return false;
  return left.mentions.every((mention, index) => {
    const other = right.mentions[index]!;
    const keys = Object.keys(mention) as (keyof ComposerMention)[];
    return keys.length === Object.keys(other).length && keys.every((key) =>
      Object.prototype.hasOwnProperty.call(other, key) && mention[key] === other[key]);
  });
}

/** Partition prose and exact mention substrings without sending placeholders to the translator. */
export function planDraftTranslation(draft: ComposerDraft): DraftTranslationPlan {
  const parts: DraftPart[] = [];
  const requests: string[] = [];
  const prose = (text: string) => {
    const request = text.trim();
    if (!request) {
      parts.push({ text });
      return;
    }
    const leading = text.slice(0, text.length - text.trimStart().length);
    const trailing = text.slice(text.trimEnd().length);
    parts.push({ text, request, leading, trailing });
    requests.push(request);
  };
  let offset = 0;
  for (const mention of [...draft.mentions].sort((a, b) => a.from - b.from)) {
    prose(draft.text.slice(offset, mention.from));
    parts.push({ text: draft.text.slice(mention.from, mention.to), mention });
    offset = mention.to;
  }
  prose(draft.text.slice(offset));
  return { parts, requests };
}

export function draftTranslationProblem(draft: ComposerDraft): string | null {
  if (draft.text.length > MAX_TEXT_LENGTH) {
    return `Translate up to ${MAX_TEXT_LENGTH.toLocaleString()} characters. Your draft has ${draft.text.length.toLocaleString()}.`;
  }
  if (planDraftTranslation(draft).requests.length === 0) return "Add text outside mentions to translate your draft.";
  return null;
}

export function rebuildTranslatedDraft(plan: DraftTranslationPlan, translations: readonly string[]): ComposerDraft {
  let text = "";
  let requestIndex = 0;
  const mentions: ComposerMention[] = [];
  for (const part of plan.parts) {
    if (part.mention) {
      const from = text.length;
      text += part.text;
      mentions.push({ ...part.mention, from, to: text.length });
    } else if (part.request !== undefined) {
      text += part.leading! + translations[requestIndex++]!.trim() + part.trailing!;
    } else {
      text += part.text;
    }
  }
  return { text, mentions };
}
