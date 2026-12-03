export interface PreviewRow { kind: "meta" | "hunk" | "add" | "remove" | "context"; old: number | null; next: number | null; text: string }
export interface Preview { state: "ready" | "empty" | "binary"; rows: PreviewRow[]; notice: string | null }
export interface SplitLine { number: number; text: string }
export interface SplitRow {
  kind: "context" | "change" | "add" | "remove" | "hunk";
  left: SplitLine | null;
  right: SplitLine | null;
  text?: string;
  block: number | null;
}
export interface ChangeBlock { kind: "change" | "add" | "remove"; start: number; oldCount: number; newCount: number }
export interface SplitPreview { rows: SplitRow[]; blocks: ChangeBlock[] }
export interface LayoutNode { id?: string; hidden?: boolean; active?: string; children?: LayoutNode[] }
export const PREVIEW_LIMITS: { rows: number; line: number };
export function wideChanges(root: LayoutNode | null | undefined): boolean;
export function parsePreview(text: string): Preview;
/** Align escaped source rows; block starts include visible hunk rows. */
export function splitPreview(preview: Preview): SplitPreview;
