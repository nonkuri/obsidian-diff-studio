import { BlockType, EditorView } from "@codemirror/view";
import type { MarkdownView } from "obsidian";

// Both editors contain the current draft. Pixels differ because of wrapping,
// Obsidian's title and properties, and the diff's deletions and spacers.
type Anchor = "start" | "end" | { line: number; fraction: number };

export function sourceEditor(view: MarkdownView) {
  if (view.getMode() !== "source") return;
  const dom = view.contentEl.querySelector<HTMLElement>(".cm-editor");
  return dom ? (EditorView.findFromDOM(dom) ?? undefined) : undefined;
}

function center(view: EditorView) {
  const dom = view.scrollDOM;
  return (
    dom.getBoundingClientRect().top + dom.clientHeight / 2 - view.documentTop
  );
}

function read(view: EditorView): Anchor {
  const dom = view.scrollDOM;
  if (dom.scrollTop <= 1) return "start";
  if (dom.scrollTop + dom.clientHeight >= dom.scrollHeight - 1) return "end";
  const y = center(view);
  const block = view.elementAtHeight(y);
  return {
    line: view.state.doc.lineAt(block.from).number,
    fraction:
      block.type === BlockType.Text && block.height
        ? Math.max(0, Math.min(1, (y - block.top) / block.height))
        : 0,
  };
}

function scrollToAnchor(view: EditorView, anchor: Anchor) {
  const dom = view.scrollDOM;
  let top = 0;
  if (anchor === "end") top = dom.scrollHeight;
  else if (anchor !== "start") {
    const doc = view.state.doc;
    const pos = doc.line(Math.min(anchor.line, doc.lines)).from;
    const line = view.lineBlockAt(pos);
    // A line block may start with a spacer or several deleted paragraphs.
    const block =
      typeof line.type !== "number"
        ? (line.type.find(
            (b) =>
              b.type === BlockType.Text || b.type === BlockType.WidgetRange,
          ) ?? line)
        : line;
    top =
      dom.scrollTop + block.top + block.height * anchor.fraction - center(view);
  }
  top = Math.max(0, Math.min(top, dom.scrollHeight - dom.clientHeight));
  if (Math.abs(dom.scrollTop - top) <= 1) return false;
  dom.scrollTop = top;
  view.requestMeasure();
  return true;
}

// Opening a comparison in a new tab can hide its source before the diff mounts.
const positions = new WeakMap<EditorView, Anchor>();
export function rememberScroll(view: EditorView | undefined) {
  if (view?.scrollDOM.clientHeight) positions.set(view, read(view));
}

export class FollowScroll {
  private observer: ResizeObserver;
  private frame?: number;
  private source: EditorView;
  private win: Window;

  constructor(
    readonly normal: EditorView,
    private draft: EditorView,
  ) {
    this.win = draft.dom.ownerDocument.defaultView!;
    this.source = normal;
    this.observer = new ResizeObserver(() => this.sync());
    for (const view of [normal, draft]) {
      view.scrollDOM.addEventListener("scroll", this.onScroll);
      this.observer.observe(view.scrollDOM);
    }
    this.sync();
  }

  private onScroll = (event: Event) => {
    const view =
      event.target === this.normal.scrollDOM ? this.normal : this.draft;
    if (!view.scrollDOM.clientHeight) return;
    // Ignore return events until the receiving editor has measured its lines.
    if (view !== this.source && this.frame !== undefined) return;
    this.source = view;
    this.sync();
  };

  redraw() {
    // Reflowing deletions or spacers must not move the editor being typed in.
    if (this.normal.scrollDOM.clientHeight) this.source = this.normal;
    this.sync();
  }

  private sync() {
    if (this.frame !== undefined) this.win.cancelAnimationFrame(this.frame);
    this.frame = this.win.requestAnimationFrame(() => {
      rememberScroll(this.source);
      this.apply(3);
    });
  }

  private apply(attempts: number) {
    const target = this.source === this.normal ? this.draft : this.normal;
    const anchor = positions.get(this.source);
    // CodeMirror only measures wrapped lines once they enter the viewport.
    if (
      attempts &&
      anchor &&
      target.scrollDOM.clientHeight &&
      scrollToAnchor(target, anchor)
    )
      this.frame = this.win.requestAnimationFrame(() =>
        this.apply(attempts - 1),
      );
    else this.frame = undefined;
  }

  destroy() {
    if (this.frame !== undefined) this.win.cancelAnimationFrame(this.frame);
    this.observer.disconnect();
    for (const view of [this.normal, this.draft])
      view.scrollDOM.removeEventListener("scroll", this.onScroll);
  }
}
