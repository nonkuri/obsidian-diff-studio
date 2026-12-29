import {
  Annotation,
  Compartment,
  EditorState,
  type Range,
} from "@codemirror/state";
import { EditorView, keymap, lineNumbers, Decoration } from "@codemirror/view";
import { defaultKeymap } from "@codemirror/commands";
import { searchKeymap } from "@codemirror/search";
import { DiffEngine, type Result, type WorkerReply } from "./engine";
import {
  decorate,
  decoration,
  pad,
  padding,
  paint,
  position,
  Spacer,
  type Side,
} from "./paint";
import { EditSession, patchText } from "./session";
import { FollowScroll } from "./scroll";
import type { Options } from "./options";

declare const WORKER_CODE: string;
const sync = Annotation.define<boolean>();
const lock = (readOnly: boolean) => [
  EditorState.readOnly.of(readOnly),
  EditorView.editable.of(!readOnly),
];
const sides = ["left", "right"] as const;
const comparisonKeys = [
  "yaml",
  "trim",
  "spaces",
  "blanks",
  "width",
  "grain",
  "similarity",
  "sentence",
  "ruby",
] as const;
export class PairEditor {
  left: EditorView;
  right: EditorView;
  private readOnly = new Compartment();
  private worker?: Worker;
  private fallback?: DiffEngine;
  private observer: ResizeObserver;
  private timer?: number;
  private generation = 0;
  private applied = -1;
  private expanded = new Set<string>();
  private inline = false;
  private disposed = false;
  private aligning = false;
  private ruler: HTMLElement;
  private focusIndex = -1;
  private result?: Result;
  private activeIme = false;
  private pads = new Map<number, number>();
  private alignQueued = false;
  private estimated = false;
  private pendingLeft?: string;
  private scroll?: FollowScroll;
  constructor(
    private host: HTMLElement,
    base: string,
    text: string,
    private session: EditSession | undefined,
    public options: Options,
    private report: (r: Result | string) => void,
    private imeEnd: () => void = () => {},
  ) {
    const create = (side: Side, doc: string) => {
      const left = side === "left",
        s = this.session;
      const container = host.ownerDocument.createElement("div");
      container.className = "ds-pane ds-" + side;
      host.append(container);
      const history = (back: boolean) => () => !!s?.history(back);
      const view = new EditorView({
        parent: container,
        doc,
        extensions: [
          left ? lock(true) : this.readOnly.of(lock(!s?.canEdit(this))),
          EditorState.transactionFilter.of((tr) =>
            tr.docChanged && !tr.annotation(sync) && (left || !s?.canEdit(this))
              ? []
              : tr,
          ),
          EditorView.lineWrapping,
          lineNumbers(),
          decoration,
          padding,
          EditorView.contentAttributes.of({
            "aria-label": left ? "基準版" : "比較対象",
            // Keep keyboard selection and copy available when contenteditable is false.
            tabindex: "0",
          }),
          keymap.of([
            ...(!left
              ? [
                  { key: "Mod-z", run: history(true), shift: history(false) },
                  { key: "Mod-y", run: history(false) },
                  {
                    key: "Mod-s",
                    run: () => {
                      void s?.flush();
                      return true;
                    },
                  },
                ]
              : []),
            ...searchKeymap,
            ...defaultKeymap,
          ]),
          EditorView.updateListener.of((update) => {
            if (
              update.heightChanged ||
              update.geometryChanged ||
              update.viewportChanged
            )
              this.align();
          }),
        ],
        dispatchTransactions: (trs, v) => {
          v.update(trs);
          for (const tr of trs)
            if (tr.docChanged && !tr.annotation(sync) && !left)
              s?.edit(tr, this);
        },
      });
      if (s && !left) {
        view.contentDOM.addEventListener("compositionstart", () => {
          if (!s.composition(true, this)) return;
          this.activeIme = true;
          this.invalidate();
        });
        view.contentDOM.addEventListener("compositionend", () =>
          queueMicrotask(() => {
            if (this.disposed || !this.activeIme) return;
            this.activeIme = false;
            s.composition(false, this);
            if (this.pendingLeft !== undefined) {
              this.setBase(this.pendingLeft);
              this.pendingLeft = undefined;
            }
            this.schedule();
            this.imeEnd();
          }),
        );
      }

      view.scrollDOM.addEventListener("scroll", () => {
        if (this.inline || this.disposed) return;
        const other = this[left ? "right" : "left"].scrollDOM;
        const y = view.scrollDOM.scrollTop;
        if (Math.abs(other.scrollTop - y) > 1) {
          other.scrollTop = y;
          // Measure the lines entering the other side before this frame paints.
          this[left ? "right" : "left"].requestMeasure();
        }
      });
      container.addEventListener("mouseover", (e) => {
        const id = (e.target as Element).closest<HTMLElement>("[data-pair]")
          ?.dataset.pair;
        if (id)
          this.host
            .querySelectorAll('[data-pair="' + id + '"]')
            .forEach((el) => el.classList.add("ds-hover"));
      });
      container.addEventListener("mouseout", () =>
        this.host
          .querySelectorAll(".ds-hover")
          .forEach((el) => el.classList.remove("ds-hover")),
      );
      return view;
    };
    this.left = create("left", base);
    this.right = create("right", text);
    this.ruler = host.ownerDocument.createElement("div");
    this.ruler.className = "ds-ruler";
    host.append(this.ruler);
    this.observer = new ResizeObserver(() => this.resize());
    this.observer.observe(host);
    session?.listeners.add(this.onSession);
    try {
      const url = URL.createObjectURL(
        new Blob([WORKER_CODE], { type: "text/javascript" }),
      );
      try {
        this.worker = new Worker(url);
      } finally {
        URL.revokeObjectURL(url);
      }
      this.worker.onmessage = ({ data }: MessageEvent<WorkerReply>) =>
        this.receive(data.generation, data.error ?? data.result);
      this.worker.onerror = () => {
        this.worker?.terminate();
        this.worker = undefined;
        this.schedule(0);
      };
    } catch {
      this.worker = undefined;
    }
    this.resize();
    this.schedule(0);
  }
  private onSession: Parameters<EditSession["listeners"]["add"]>[0] = (
    changes,
    source,
    selection,
  ) => {
    if (this.disposed) return;
    const s = this.session!;
    const editable = s.canEdit(this);
    if (this.right.state.readOnly === editable)
      this.right.dispatch({
        effects: this.readOnly.reconfigure(lock(!editable)),
      });
    if (changes) {
      if (source !== this)
        this.right.dispatch({
          changes,
          selection:
            source === undefined && this.right.hasFocus ? selection : undefined,
          annotations: sync.of(true),
        });
      this.schedule();
    }
  };
  setBase(text: string) {
    this.invalidate();
    if (this.activeIme) {
      this.pendingLeft = text;
      return;
    }
    const before = this.left.state.doc.toString();
    if (text !== before)
      this.left.dispatch({
        changes: patchText(before, text),
        annotations: sync.of(true),
      });
    this.schedule(0);
  }
  followScroll(normal?: EditorView) {
    if (normal === this.scroll?.normal) return;
    this.scroll?.destroy();
    this.scroll = normal ? new FollowScroll(normal, this.right) : undefined;
  }
  configure(o: Options) {
    const before = this.options;
    this.options = o;
    const compare = comparisonKeys.some((key) => o[key] !== before[key]);
    const folding = before.fold !== o.fold || before.context !== o.context;
    if (compare || folding) this.expanded.clear();
    if (compare) this.schedule(0);
    const inline = this.inline;
    this.resize();
    if (compare) return;
    if (
      inline === this.inline &&
      (folding || before.whitespace !== o.whitespace)
    )
      this.redraw();
    if (
      before.paper !== o.paper &&
      this.result &&
      this.applied === this.generation
    )
      this.report(this.result);
  }
  private resize() {
    const width = this.host.clientWidth;
    const { displayMode, narrow } = this.options;
    const inline =
      displayMode === "inline" ||
      (displayMode === "auto" && width > 0 && width < narrow);
    this.host.classList.toggle("ds-inline", inline);
    // "left" and "right" keep their comparison roles regardless of screen position.
    this.host.classList.toggle("ds-swapped", !inline && this.options.swapSides);
    this.host.classList.toggle("ds-blue", this.options.blue);
    this.host.classList.toggle("ds-lines", this.options.lines);
    if (inline !== this.inline) {
      this.inline = inline;
      this.redraw();
    }
    this.align();
  }
  invalidate() {
    this.generation++;
    window.clearTimeout(this.timer);
  }
  schedule(delay = this.options.delay) {
    this.invalidate();
    if (this.activeIme || this.disposed) return;
    this.timer = window.setTimeout(() => {
      const generation = this.generation,
        left = this.left.state.doc.toString(),
        right = this.right.state.doc.toString();
      if (this.worker)
        this.worker.postMessage({
          generation,
          left,
          right,
          options: this.options,
        });
      else {
        let result: Result | string;
        try {
          this.fallback ??= new DiffEngine();
          result = this.fallback.compare(left, right, this.options);
        } catch (error) {
          result = String(error);
        }
        this.receive(generation, result);
      }
    }, delay);
  }
  private receive(generation: number, r: Result | string) {
    if (generation !== this.generation || this.disposed || this.activeIme)
      return;
    if (typeof r !== "string") {
      this.result = r;
      this.applied = generation;
      this.focusIndex = -1;
      this.redraw();
    }
    this.report(r);
  }
  private redraw() {
    const r = this.result;
    if (!r || this.applied !== this.generation || this.disposed) return;
    this.pads.clear();
    this.estimated = false;
    for (const side of sides) {
      const v = this[side];
      const data = decorate(
        r,
        side,
        v.state.doc,
        this.left.state.doc,
        this.options,
        this.inline,
        this.expanded,
        (id) => {
          this.expanded.add(id);
          this.redraw();
        },
      );
      v.dispatch({ effects: [paint.of(data), pad.of(Decoration.none)] });
    }
    this.ruler.replaceChildren();
    r.hunks.forEach(([start], i) => {
      const mark = this.host.ownerDocument.createElement("button");
      mark.style.top = (100 * start) / r.rows.length + "%";
      mark.title = "変更 " + (i + 1);
      mark.onclick = () => this.jump(i);
      this.ruler.append(mark);
    });
    this.align();
    this.scroll?.redraw();
  }
  private align() {
    if (
      this.aligning ||
      this.inline ||
      this.disposed ||
      this.alignQueued ||
      this.applied !== this.generation
    )
      return;
    this.alignQueued = true;
    // A microtask runs after CodeMirror measures lines but before the next paint.
    queueMicrotask(() => {
      this.alignQueued = false;
      const r = this.result;
      if (
        this.inline ||
        this.disposed ||
        !r ||
        this.applied !== this.generation ||
        !this.host.clientWidth
      )
        return;
      this.aligning = true;
      try {
        // New spacers can move unmeasured lines into view, so check them as well.
        let changed = true;
        for (let pass = 0; changed && pass < 4; pass++)
          changed = this.placeSpacers(r);
        if (changed) this.right.requestMeasure({ read: () => this.align() });
      } finally {
        this.aligning = false;
      }
    });
  }
  private placeSpacers(r: Result) {
    // This public call completes any pending measurement. Comparing one measured
    // side with one estimated side would make the spacers oscillate.
    for (const side of sides) this[side].elementAtHeight(0);
    const { left, right } = this;
    const points = r.rows.flatMap((row, i) =>
      row.left.length && row.right.length
        ? [
            {
              i,
              l: left.state.doc.line(row.left[0]).from,
              b: right.state.doc.line(row.right[0]).from,
            },
          ]
        : [],
    );
    type Point = (typeof points)[number];
    const within = (v: EditorView, p: number) =>
      p >= v.viewport.from && p <= v.viewport.to;
    const both = ({ l, b }: Point) => within(left, l) && within(right, b);
    const either = ({ l, b }: Point) => within(left, l) || within(right, b);
    // Heights outside the viewport are estimates, and changing a spacer there
    // changes the estimate. After the first pass, keep those spacers and absorb
    // their error at the first measured row.
    const live = !this.estimated
      ? () => true
      : points.some(both)
        ? both
        : either;
    const pads = new Map<number, number>(),
      marks: { left: Range<Decoration>[]; right: Range<Decoration>[] } = {
        left: [],
        right: [],
      };
    const add = (side: Side, at: number, height: number, end = false) =>
      marks[side].push(
        Decoration.widget({
          widget: new Spacer(height),
          block: true,
          side: end ? 1 : -1,
        }).range(at),
      );
    let delta = 0,
      changed = false;
    for (const point of points) {
      const { i, l, b } = point;
      const previous = this.pads.get(i) ?? 0;
      // lineBlockAt includes a leading widget in the block. Its top precedes that widget.
      let amount = live(point)
        ? left.lineBlockAt(l).top - right.lineBlockAt(b).top + delta
        : previous;
      if (Math.abs(amount) < 0.5) amount = 0;
      if (amount) {
        pads.set(i, amount);
        if (amount > 0) add("right", b, amount);
        else add("left", l, -amount);
      }
      if (Math.abs(amount - previous) >= 0.5) changed = true;
      delta += previous - amount;
    }
    const end = r.rows.length,
      previous = this.pads.get(end) ?? 0,
      amount = previous + left.contentHeight - right.contentHeight + delta;
    if (Math.abs(amount - previous) >= 0.5) changed = true;
    // Keep both widgets, even when empty, so that the estimate is stable.
    pads.set(end, amount);
    add("left", left.state.doc.length, Math.max(0, -amount), true);
    add("right", right.state.doc.length, Math.max(0, amount), true);
    this.estimated = true;
    if (changed) {
      this.pads = pads;
      for (const side of sides)
        this[side].dispatch({
          effects: pad.of(Decoration.set(marks[side], true)),
        });
    }
    return changed;
  }
  navigate(direction: number) {
    const r = this.result;
    if (!r?.hunks.length || this.applied !== this.generation) return;
    const at = this.right.state.selection.main.head;
    const pos = (i: number) =>
      position(r.rows, i, "right", this.right.state.doc);
    let n = this.focusIndex;
    if (n < 0 || pos(r.hunks[n][0]) !== at) {
      n =
        direction === 1
          ? r.hunks.findIndex(([i]) => pos(i) > at)
          : r.hunks.findLastIndex(([i]) => pos(i) < at);
      if (n < 0 && direction === 1) n = 0;
    } else n += direction;
    this.jump((n + r.hunks.length) % r.hunks.length);
  }
  private jump(i: number) {
    if (this.applied !== this.generation || !this.result) return;
    this.focusIndex = i;
    for (const side of sides) {
      const v = this[side],
        anchor = position(
          this.result.rows,
          this.result.hunks[i][0],
          side,
          v.state.doc,
        );
      v.dispatch({
        selection: { anchor },
        effects: EditorView.scrollIntoView(anchor, { y: "center" }),
      });
    }
    this.right.focus();
  }
  revert() {
    const r = this.result;
    if (!r || this.applied !== this.generation || !this.session?.canEdit(this))
      return false;
    const doc = this.right.state.doc,
      at = doc.lineAt(this.right.state.selection.main.head).number;
    const idx = r.hunks.findIndex(
      ([a, b]) =>
        r.rows.slice(a, b).some((row) => row.right.includes(at)) ||
        position(r.rows, a, "right", doc) ===
          this.right.state.selection.main.head,
    );
    if (idx < 0) return false;
    const [a, b] = r.hunks[idx],
      rows = r.rows.slice(a, b);
    const before = rows.flatMap((v) =>
      v.left.map((n) => this.left.state.doc.line(n).text),
    );
    const after = rows.flatMap((v) => v.right);
    const text = doc.toString().split("\n");
    const first =
      after[0] ??
      r.rows.slice(b).find((v) => v.right.length)?.right[0] ??
      text.length + 1;
    // Only remove lines which took part in the comparison. Ignored blank lines survive.
    const removed = new Set(after);
    const replacement = [
      ...text.slice(0, first - 1),
      ...before,
      ...text.slice(first - 1).filter((_, i) => !removed.has(i + first)),
    ];
    this.right.dispatch({
      changes: patchText(doc.toString(), replacement.join("\n")),
      userEvent: "input.revert",
    });
    return true;
  }
  destroy() {
    this.disposed = true;
    this.followScroll();
    this.invalidate();
    this.session?.listeners.delete(this.onSession);
    if (this.activeIme) this.session?.composition(false, this);
    this.observer.disconnect();
    this.worker?.terminate();
    this.left.destroy();
    this.right.destroy();
    this.host.replaceChildren();
  }
}
