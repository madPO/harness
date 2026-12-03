import { div, PathBuilder } from "gpui-kit";
import { h_flex, v_flex, Scrollbar } from "gpui-base";
import { settings } from "herdr";
import { scrollList, listWheelHandler } from "./list.js";

const DIFF = { row: 20, gutter: 64, connector: 32, scrollbar: 16, text: 12 };
const CHANGE_HIGHLIGHT_ALPHA = "40";
const colorOf = (kind, t) => kind === "add" ? t.ansi2 : kind === "remove" ? t.ansi1 : (t.ansi4 ?? t.accent);
const labelOf = (kind) => kind === "add" ? "Added" : kind === "remove" ? "Removed" : "Modified";

function gutter(row, side, t) {
  const line = row[side];
  return h_flex().w(DIFF.gutter).h_full().flex_none().items_center().text_color(t.muted)
    .child(div().flex_1().min_w(0).text_right().pr(8).child(line ? String(line.number) : ""));
}

function paneRow(row, side, t) {
  return h_flex().flex_1().min_w(0).h_full()
    .when(Boolean(row[side]) && row.kind !== "context", (el) => el.bg(colorOf(row.kind, t) + CHANGE_HIGHLIGHT_ALPHA))
    .child(gutter(row, side, t));
}

function connector(block, index, top, t, id) {
  const width = DIFF.connector, oldHeight = block.oldCount * DIFF.row, newHeight = block.newCount * DIFF.row;
  // The missing side collapses to a point; unequal changes retain their own source heights.
  const path = PathBuilder.stroke(1)
    .move_to(0, 0).line_to(width, 0).line_to(width, newHeight)
    .cubic_bezier_to(0, oldHeight, width / 2, newHeight, width / 2, oldHeight).line_to(0, 0);
  return div().id(`${id}-diff-block-${index}`).absolute().left(0).right(0)
    .top(block.start * DIFF.row - top).h(Math.max(oldHeight, newHeight)).overflow_hidden()
    .role("group").accessibility_label(`${labelOf(block.kind)} region: ${block.oldCount} old lines, ${block.newCount} new lines`)
    .child(window.paint_path(path.build(), colorOf(block.kind, t)).absolute().inset_0());
}

function sourcePane(id, side, width, rows) {
  return h_flex().flex_1().min_w(0).h_full().overflow_hidden()
    .child(div().w(DIFF.gutter).flex_none())
    .child(div().id(`${id}-diff-${side}-x`).flex_1().min_w(0).h_full().overflow_x_scroll()
      .child(div().w_full().min_w(width).h_full().relative().children(rows)));
}

function horizontalBar(id, side) {
  return h_flex().flex_1().min_w(0).h_full()
    .child(div().w(DIFF.gutter).flex_none())
    .child(div().flex_1().min_w(0).h_full().relative()
      .child(Scrollbar.horizontal(`${id}-diff-${side}-x`).mode("always").viewport_from_layout().absolute().inset_0()));
}

// One ordinary list owns vertical positioning. Only source columns scroll horizontally.
export function splitDiff(view, t, preview) {
  const rows = preview?.split.rows ?? [], blocks = preview?.split.blocks ?? [];
  const listId = `${view.id}-diff-y`, sources = { left: [], right: [] }, visibleBlocks = new Set();
  const list = scrollList(view, listId, { count: rows.length, row: DIFF.row, wheeled: () => {},
    draw: (i) => {
      const row = rows[i], top = i * DIFF.row - view.scrollTop[listId];
      if (row.block !== null) visibleBlocks.add(row.block);
      for (const side of ["left", "right"]) {
        if (!row[side] && row.kind !== "hunk") continue;
        sources[side].push(div().id(`${view.id}-diff-${side}-row-${i}`).absolute().left(0).top(top)
          .h(DIFF.row).w_full().px(6).flex_none().whitespace_nowrap()
          .text_color(row.kind === "hunk" ? t.muted : t.foreground)
          .child(row.kind === "hunk" ? row.text ?? "" : row[side].text));
      }
      return h_flex().id(`${view.id}-diff-row-${i}`).h(DIFF.row).items_center()
        .when(row.kind === "hunk", (el) => el.id(`${view.id}-diff-hunk-${i}`).bg(t.raised))
        .role("group").accessibility_label(row.kind === "hunk" ? row.text ?? "Diff hunk"
          : row.kind === "context" ? "Unchanged source" : `${labelOf(row.kind)} source${!row.left ? ", old side blank" : !row.right ? ", new side blank" : ""}`)
        .child(paneRow(row, "left", t))
        .child(div().w(DIFF.connector).h_full().flex_none().bg(t.raised))
        .child(paneRow(row, "right", t));
    } }).size_full();
  const top = view.scrollTop[listId];
  // These overlays share the list's visible rows, so native horizontal motion never moves gutters or the divider.
  list.child(h_flex().absolute().inset_0().min_w(0)
    .child(div().flex_1().min_w(0))
    .child(div().w(DIFF.connector).h_full().flex_none().relative().overflow_hidden()
      .children([...visibleBlocks].map((index) => connector(blocks[index], index, top, t, view.id))))
    .child(div().flex_1().min_w(0)));
  list.child(h_flex().absolute().inset_0().min_w(0)
    .child(sourcePane(view.id, "left", preview?.widths.left ?? 0, sources.left))
    .child(div().w(DIFF.connector).flex_none())
    .child(sourcePane(view.id, "right", preview?.widths.right ?? 0, sources.right)));
  // Capture before the native source scrollers; the separate scrollbar row stays draggable.
  list.child(div().id(`${view.id}-diff-wheel`).absolute().inset_0()
    .on_scroll_wheel(listWheelHandler(view, listId, { count: rows.length, row: DIFF.row, wheeled: () => {} })));
  return v_flex().flex_1().min_h(0).min_w(0)
    .child(div().id(`${view.id}-diff-frame`).flex_1().min_h(0).min_w(0).relative()
      .font_family(settings()?.font_family ?? "JetBrains Mono").text_size(DIFF.text)
      .border(2).border_color(view.handles.diff.is_focused() ? t.accent : t.border)
      .track_focus(view.handles.diff).tab_index(0)
      .role("group").accessibility_label("Read-only split diff. Old source left, new source right. Arrow keys and Page keys scroll both sides.")
      .on_key_down((e, cx) => {
        if (!view.handles.diff.is_focused() || !["up", "down", "pageup", "pagedown", "home", "end"].includes(e.key)) return;
        const height = view.listHeight?.[listId] ?? 0, max = Math.max(0, rows.length * DIFF.row - height);
        const step = e.key.startsWith("page") ? height : DIFF.row, from = view.scrollTop?.[listId] ?? 0;
        view.scrollTop = { ...view.scrollTop, [listId]: e.key === "home" ? 0 : e.key === "end" ? max
          : Math.max(0, Math.min(max, from + (["up", "pageup"].includes(e.key) ? -step : step))) };
        cx.stop_propagation(); cx.notify();
      }).child(list))
    .child(h_flex().h(DIFF.scrollbar).flex_none().min_w(0)
      .child(horizontalBar(view.id, "left"))
      .child(div().w(DIFF.connector).flex_none().bg(t.raised))
      .child(horizontalBar(view.id, "right")));
}
