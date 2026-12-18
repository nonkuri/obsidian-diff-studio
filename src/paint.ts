import {
  RangeSet,
  StateEffect,
  StateField,
  type Range,
  type Text,
} from "@codemirror/state";
import {
  Decoration,
  EditorView,
  WidgetType,
  GutterMarker,
  lineNumberMarkers,
  type DecorationSet,
} from "@codemirror/view";
import type { Result, Row } from "./engine";
import type { Options } from "./options";
import { singleGrapheme } from "./inline";

class Marker extends GutterMarker {
  constructor(readonly text: string) {
    super();
  }
  eq(other: Marker) {
    return this.text === other.text;
  }
  toDOM(view: EditorView) {
    const el = view.dom.ownerDocument.createElement("span");
    el.textContent = this.text;
    return el;
  }
}
class Label extends WidgetType {
  constructor(
    readonly text: string,
    readonly cls: string,
    readonly click?: () => void,
  ) {
    super();
  }
  toDOM(view: EditorView) {
    const el = view.dom.ownerDocument.createElement(
      this.click ? "button" : "span",
    );
    el.textContent = this.text;
    el.className = "ds-" + this.cls;
    if (this.click) el.onclick = this.click;
    return el;
  }
}
export class Spacer extends WidgetType {
  constructor(readonly height: number) {
    super();
  }
  get estimatedHeight() {
    return this.height;
  }
  eq(other: Spacer) {
    return this.height === other.height;
  }
  toDOM(view: EditorView) {
    const el = view.dom.ownerDocument.createElement("div");
    el.className = "ds-space";
    el.style.height = this.height + "px";
    return el;
  }
}
type Paint = { marks: DecorationSet; markers: RangeSet<GutterMarker> };
export const paint = StateEffect.define<Paint>(),
  pad = StateEffect.define<DecorationSet>();
export const padding = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update: (v, tr) =>
    tr.effects.find((e) => e.is(pad))?.value ?? v.map(tr.changes),
  provide: (f) => EditorView.decorations.from(f),
});
export const decoration = StateField.define<Paint>({
  create: () => ({
    marks: Decoration.none,
    markers: RangeSet.of<GutterMarker>([]),
  }),
  update(v, tr) {
    for (const e of tr.effects) if (e.is(paint)) return e.value;
    if (!tr.docChanged) return v;
    return {
      marks: v.marks.map(tr.changes),
      markers: v.markers.map(tr.changes),
    };
  },
  provide: (f) => [
    EditorView.decorations.from(f, (v) => v.marks),
    lineNumberMarkers.from(f, (v) => v.markers),
  ],
});

export type Side = "left" | "right";
export function position(rows: Row[], i: number, side: Side, doc: Text) {
  while (i < rows.length) {
    const n = rows[i++][side][0];
    if (n) return doc.line(n).from;
  }
  return doc.length;
}
export function decorate(
  data: Result,
  side: Side,
  doc: Text,
  base: Text,
  o: Options,
  inline: boolean,
  expanded: Set<string>,
  show: (id: string) => void,
): Paint {
  const marks: Range<Decoration>[] = [],
    markers: Range<GutterMarker>[] = [];
  const left = side === "left";
  function fold(first: number, last: number, label: string, id: string) {
    if (expanded.has(id) || last < first) return;
    marks.push(
      Decoration.replace({
        widget: new Label(label, "fold", () => show(id)),
        block: true,
        inclusive: false,
      }).range(doc.line(first).from, doc.line(last).to),
    );
  }
  const front = data.front[left ? 0 : 1];
  if (front) fold(1, front, "プロパティを表示", "yaml");
  const rows = data.rows;
  if (o.fold) {
    for (let i = 0; i < rows.length;) {
      if (rows[i].kind !== "equal") {
        i++;
        continue;
      }
      const start = i;
      while (i < rows.length && rows[i].kind === "equal") i++;
      const a = start + (start ? o.context : 0),
        b = i - (i < rows.length ? o.context : 0);
      if (b - a > 1)
        fold(
          rows[a][side][0],
          rows[b - 1][side][0],
          "… " + (b - a) + " 段落を表示",
          String(start),
        );
    }
  }
  const spaces = (from: number, to: number) => {
    for (const m of doc.sliceString(from, to).matchAll(/[ \u3000\t]/g)) {
      const pos = from + m.index;
      marks.push(
        Decoration.mark({
          class: "ds-whitespace",
          attributes: {
            "data-symbol": m[0] === " " ? "·" : m[0] === "\t" ? "→" : "□",
          },
        }).range(pos, pos + 1),
      );
    }
  };
  if (o.whitespace === "all") spaces(0, doc.length);
  function highlight(from: number, to: number, id: string) {
    if (to <= from) return;
    marks.push(
      Decoration.mark({
        class:
          "ds-change" +
          (to - from === 1 || singleGrapheme(doc.sliceString(from, to))
            ? " ds-single"
            : ""),
        attributes: { "data-pair": id },
      }).range(from, to),
    );
    if (o.whitespace === "changes") spaces(from, to);
    for (let i = doc.lineAt(from).number; i < doc.lineAt(to).number; i++)
      marks.push(
        Decoration.widget({ widget: new Label("↵", "newline") }).range(
          doc.line(i).to,
        ),
      );
  }
  rows.forEach((r, i) => {
    if (r.kind === "equal") return;
    const single = r.kind === "add" || r.kind === "delete";
    for (const n of r[side]) {
      const line = doc.line(n);
      marks.push(
        Decoration.line({ class: single ? "ds-whole" : "ds-replaced" }).range(
          line.from,
        ),
      );
      markers.push(
        new Marker(n + " " + (single ? (left ? "−" : "+") : "~")).range(
          line.from,
        ),
      );
      if (single) highlight(line.from, line.to, String(i));
    }
    if (inline && !left && r.kind === "delete") {
      const at = position(rows, i, "right", doc);
      marks.push(
        Decoration.widget({
          widget: new Label(base.line(r.left[0]).text || "↵", "removed"),
          block: true,
          side: at === doc.length ? 1 : -1,
        }).range(at),
      );
    }
    r.changes.forEach((s, k) => {
      const id = i + "-" + k;
      highlight(left ? s.a : s.x, left ? s.b : s.y, id);
      if (inline && !left && s.a < s.b)
        marks.push(
          Decoration.widget({
            widget: new Label(base.sliceString(s.a, s.b), "removed"),
            side: -1,
          }).range(s.x),
        );
    });
  });
  return {
    marks: Decoration.set(marks, true),
    markers: RangeSet.of(markers, true),
  };
}
