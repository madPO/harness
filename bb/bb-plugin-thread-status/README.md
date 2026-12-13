# Thread status

Toggle BB's left sidebar between ordinary threads and threads requiring attention. Your current conversation stays open.
The ordinary thread list remains native and badge-free.

## Install

1. Run `npm install --include=dev` in this directory.
2. Run `bb plugin build`.
3. Run `bb plugin install .`.
4. Click **Show attention threads** beside **New thread** in the sidebar header.
5. Click **Show all threads** to restore the ordinary thread list.

Requires BB 0.52 or newer with Plugin SDK 0.6.255 or newer.
The plugin retains its installed `thread-status` identity during updates.

Automatic navigation selects the attention-enabled Rail.
If another navigation provider is selected explicitly, choose **Attention navigation** under Settings → Appearance → Navigation.
Existing Rail destinations and the native New thread action remain available.

## Attention sidebar

The header button shows the live actionable thread count across all projects.
The button switches only the sidebar thread-list provider. It does not navigate, open a page, or change conversations.
The selected mode persists across reloads and synchronizes across windows.
The second click restores the previous ordinary provider, including a previously selected custom thread list.
BB's bundled ordinary provider is `thread-list/thread-list`.

Compact cards borrow Wrangler's [agent-list layout](https://github.com/imsalik/wrangler/blob/main/docs/images/agents-list.png).
Each card shows its project initial and name, status label, provider glyph, task title, and available branch.
Groups collapse independently. Large groups initially show 40 cards, with an explicit button exposing every remaining card.

| Group | Meaning |
| --- | --- |
| Needs you | The agent needs approval or an answer. Takes precedence over failures. |
| Errors | The agent failed, or a queued message failed to send. Open the thread for details. |
| Done | An unread successful agent turn ended. **Task completion has not been verified.** |

Open a card to enter its normal BB conversation. Attention mode stays selected.
Reading a successful turn removes its **Done** card.
Errors remain visible after reading while BB still reports an error.
Running work prevents a false **Done**, even when an unread success indicator remains.
Idle, working, waiting, draft, and queued-only threads do not appear.
Archived and hidden internal threads also stay out. Unknown provider states never imply **Done**.

Cards preserve native links, modified clicks, split dragging, thread shortcuts, and BB's context menu.
Opening a card closes the mobile sidebar drawer.
The sidebar reports loading and connection errors separately.
An empty attention list says **Nothing needs your attention**.
Failed switches show a BB error notification without claiming that the mode changed.
Mode failures replace the header count with **!**. The button's tooltip and accessible label explain the error.
Click the attention button again to retry a failed mode read or switch.

The plugin uses BB's shared live thread roster. It does not inspect transcripts, persist completion history, or poll.
It registers no central page, normal-row metadata, conversation replacement, or app-shell content script.
The mode controller changes the public `sidebar.threadListProvider` preference through BB's SDK.
Rail integration uses an experimental SDK contract, including BB's deprecated original-Rail delegate.

## Focused development checks

```sh
npm test -- app.test.tsx attention.test.ts server.test.ts
npm run typecheck
bb plugin build
```

Tests cover roster filtering, sidebar cards, native navigation, and persisted toggle behavior.
Check rendered sizing, mobile drawers, theme contrast, and unchanged conversation routing in BB.
