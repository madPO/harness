---
name: thread-status
description: Explain the Thread status plugin's attention-only sidebar toggle and native thread navigation.
---

# Thread attention sidebar

Thread status adds an attention toggle beside **New thread** in BB's sidebar header.
The ordinary thread list remains native and badge-free.

1. Enable the plugin in BB.
2. Click **Show attention threads** to filter the left sidebar across all projects.
3. Open a card to respond or inspect the normal BB conversation.
4. Click **Show all threads** to restore the previous ordinary thread list.

The toggle changes only the sidebar provider. It never navigates to a central page or changes your current conversation.
Attention mode stays selected when you open a card.
The selected mode persists across reloads and synchronizes across windows.
A previously selected custom ordinary thread list is restored on the second click.
BB's bundled ordinary provider is `thread-list/thread-list`.

The button shows the live actionable thread count.
Compact sidebar cards show project, status, task title, provider glyph, and available branch.
Groups collapse independently. Use **Show more** when a group exceeds its initial 40 cards.
The sidebar groups **Needs you**, **Errors**, then **Done**.
**Needs you** takes precedence when a thread also reports an error.
**Done** means an unread successful agent turn ended. It never means task completion was verified.
Reading the turn removes its **Done** card. Running background work prevents **Done**.
Errors remain visible after reading while BB still reports an error.
Working, idle, waiting, draft, and queued-only threads stay out.
Archived and hidden internal threads also stay out. Unknown provider states never imply success.

Cards retain BB's context menu, thread shortcuts, split dragging, and native modified links.
Opening a card closes the mobile sidebar drawer.
The existing Rail destinations and New thread action remain unchanged.
Automatic navigation selects the attention-enabled Rail.
If another navigation provider is selected explicitly, choose **Attention navigation** under Settings → Appearance → Navigation.

Loading and errors never masquerade as an empty list or a successful switch.
Mode failures show a BB error notification and an **!** indicator on the attention button.
The button's tooltip and accessible label explain the error.
Click the attention button again to retry a failed mode read or switch.
The plugin reconciles persisted mode after reconnection without polling.
It uses the shared active roster and changes only the public `sidebar.threadListProvider` preference.
It does not replace conversations, inspect transcripts, persist completion history, add normal-row badges, or register content scripts.
It provides no agent commands or plugin settings.
Install from the plugin directory with `bb plugin build` followed by `bb plugin install .`.
