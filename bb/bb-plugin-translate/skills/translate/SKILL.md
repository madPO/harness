---
name: translate
description: Explain BB Translate selection and outgoing draft translation, persistent language pairs, safe apply and undo, manual sending, and privacy.
---

# BB Translate

## Translate selected text

1. Select text in an agent dialog or sidebar.
2. Click **Translate** beside **Add to chat**.
3. Read the translation in the anchored popup.
4. Choose source and target languages as needed.
5. Use the popup translation action to submit changed choices.

## Translate an outgoing draft

1. Write a draft in BB's native composer.
2. Open **Translate draft**.
3. Choose outgoing languages, translate, and review the preview.
4. Click **Apply translation** to update the draft.
5. Review the result, then send manually through BB's normal **Send** action.
6. Use **Undo translation** before editing or sending to restore the original text.

The plugin never submits messages or replaces BB's composer.
Apply checks the latest text and full mention metadata atomically.
If the draft changed during translation or after preview, translate the current draft again.
Undo only restores the unchanged applied draft and becomes unavailable after later edits or successful manual send.
Apply and Undo preserve the latest attachments.
Mention text and metadata stay intact; ranges adjust to the translated prose.
Whitespace surrounding each translated prose span stays intact.

## Language preferences

Reading defaults to automatic detection and Russian.
Outgoing translation defaults to automatic detection and English.
BB remembers both pairs independently across reopening and restarts.
Settings are also available under **Settings → Installed plugins → Translate**.
The plugin has no translation CLI command or agent tool.

## Install

From the repository root, install development dependencies and build:

```sh
cd bb/bb-plugin-translate
npm install --ignore-scripts
npm run build
cd ../..
bb plugin install ./bb/bb-plugin-translate
```

Installation requires a reachable running BB server.
Rebuild after source changes, then run `bb plugin reload translate`.
The selection-toolbar DOM adapter targets BB 0.51.0 and may need updates after host UI changes.

## Privacy and limits

Explicit selection translation sends selected text to Google over HTTPS.
Outgoing translation sends prose spans between mentions sequentially, with the outgoing language codes.
Outgoing mention text and placeholder tokens are never sent to Google.
Do not submit confidential text without permission to send that text to Google.
The plugin does not log, store, or cache selections, drafts, or translations.
Only language preferences persist.

The unofficial keyless Google Translate endpoint needs no account or API key.
Google can throttle, block, or change the endpoint without notice.
The plugin does not retry automatically or switch providers.
Selections and complete drafts must fit within 5,000 UTF-16 code units.
Translation requires non-whitespace prose; outgoing mention-only drafts have nothing to translate.
Requests time out after 15 seconds; four requests can run concurrently per backend instance.
A translation is not authoritative; verify important technical or legal wording independently.
