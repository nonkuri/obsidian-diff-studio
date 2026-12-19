import { diffArrays } from "diff";
import { half, type Options } from "./options";

const chars = new Intl.Segmenter("ja", { granularity: "grapheme" });
export function singleGrapheme(text: string) {
  return chars.segment(text).containing(0)?.segment.length === text.length;
}
const words = new Intl.Segmenter("ja", { granularity: "word" });
export type Span = { a: number; b: number; x: number; y: number };
export const normalize = (s: string, o: Options) => {
  let t = (o.trim ? s.trimEnd() : s).normalize("NFC");
  if (o.width) t = half(t);
  return o.spaces ? t.replace(/\u3000/g, " ") : t;
};
export function tokens(raw: string, o: Options) {
  const offsets: number[] = [],
    g: string[] = [];
  const charOptions = { ...o, trim: false };
  let at = 0;
  for (const line of raw.split("\n")) {
    const body = o.trim ? line.trimEnd() : line;
    for (const { segment, index } of chars.segment(body)) {
      offsets.push(at + index);
      g.push(normalize(segment, charOptions));
    }
    if (at + line.length === raw.length) offsets.push(at + body.length);
    else {
      offsets.push(at + line.length);
      g.push("\n");
    }
    at += line.length + 1;
  }
  const grams = new Map<string, number>();
  for (let i = 1; i < g.length; i++) {
    const key = g[i - 1] + g[i];
    grams.set(key, (grams.get(key) ?? 0) + 1);
  }
  return { g, offsets, grams };
}
export type Tokens = ReturnType<typeof tokens>;
export const count = (g: string[]) =>
  g.reduce((n, t) => n + Number(/\S/u.test(t)), 0);

// Myers frontier only. At distance d, LCS cannot exceed (m+n-d)/2.
export function score(
  a: Tokens,
  b: Tokens,
  minimum: number,
  diceOnly: boolean,
) {
  const m = a.g.length,
    n = b.g.length,
    total = m + n;
  if (!total) return 1;
  let matches = 0;
  const [small, large] =
    a.grams.size < b.grams.size ? [a.grams, b.grams] : [b.grams, a.grams];
  for (const [k, v] of small) matches += Math.min(v, large.get(k) ?? 0);
  const dice = matches ? (2 * matches) / (total - 2) : 0;
  if (
    diceOnly ||
    Math.max(m, n) > 500 ||
    (2 * Math.min(m, n)) / total < Math.max(minimum, dice)
  )
    return dice;
  const max = Math.floor(total * (1 - Math.max(minimum, dice)) + 1e-8);
  const v = new Int16Array(2 * max + 3),
    z = max + 1;
  for (let d = 0; d <= max; d++) {
    for (let k = -d; k <= d; k += 2) {
      const i = z + k;
      let x =
        k === -d || (k !== d && v[i - 1] < v[i + 1]) ? v[i + 1] : v[i - 1] + 1;
      let y = x - k;
      while (x < m && y < n && a.g[x] === b.g[y]) {
        x++;
        y++;
      }
      if (x >= m && y >= n) return Math.max(dice, (total - d) / total);
      v[i] = x;
    }
  }
  return dice;
}

function boundaries(g: string[]) {
  const text = g.join(""),
    index = new Map<number, number>();
  let at = 0;
  g.forEach((c, i) => {
    index.set(at, i);
    at += c.length;
  });
  const result = new Set([0, g.length]);
  for (const w of words.segment(text)) {
    const i = index.get(w.index);
    if (i !== undefined) result.add(i);
  }
  return result;
}
function merge(
  spans: Span[],
  absorb?: (left: Span, right: Span, gap: number) => boolean,
) {
  const out: Span[] = [];
  for (const s of spans) {
    const p = out.at(-1);
    if (p && (s.a <= p.b || absorb?.(p, s, s.a - p.b))) {
      p.b = Math.max(p.b, s.b);
      p.y = Math.max(p.y, s.y);
    } else out.push({ ...s });
  }
  return out;
}
function units(g: string[], ruby: boolean) {
  const text = g.join(""),
    out: [number, number][] = [];
  let at = 0,
    i = 0;
  for (const m of text.matchAll(
    /…{2,}|―{2,}|[！？]+\u3000?|[｜|][^｜|《》\n]+《[^《》\n]+》|(?<![\p{Script=Han}々])[\p{Script=Han}々]+《[^《》\n]+》|《《[^《》\n]+》》/gu,
  )) {
    if (!ruby && m[0].includes("《")) continue;
    while (at < m.index) at += g[i++].length;
    const start = i;
    while (at < m.index + m[0].length) at += g[i++].length;
    out.push([start, i]);
  }
  return out;
}
function cleanup(raw: Span[], a: string[], b: string[], o: Options) {
  const A = boundaries(a),
    B = boundaries(b);
  const size = (p: Span) => Math.max(p.b - p.a, p.y - p.x);
  let edits = merge(
    raw,
    (p, s, gap) =>
      gap <= Math.min(size(p), size(s)) &&
      !(A.has(p.b) && A.has(s.a) && B.has(p.y) && B.has(s.x)),
  );
  function extend(g: string[], edges: Set<number>, i: number, d: number) {
    if (edges.has(i)) return 0;
    for (let k = 1; k <= 2; k++) {
      if (!/^[ぁ-ゖァ-ヺー]+$/u.test(g[d === 1 ? i + k - 1 : i - k] ?? ""))
        return 0;
      if (edges.has(i + d * k)) return k;
    }
    return 0;
  }
  edits = edits.map((s, i) => {
    if (s.a === s.b || s.x === s.y) return s;
    const left = Math.min(
      s.a - (edits[i - 1]?.b ?? 0),
      Math.max(extend(a, A, s.a, -1), extend(b, B, s.x, -1)),
    );
    const right = Math.min(
      (edits[i + 1]?.a ?? a.length) - s.b,
      Math.max(extend(a, A, s.b, 1), extend(b, B, s.y, 1)),
    );
    return { a: s.a - left, b: s.b + right, x: s.x - left, y: s.y + right };
  });
  const ua = units(a, o.ruby),
    ub = units(b, o.ruby);
  edits = merge(edits);
  for (let i = 0; i < edits.length; i++) {
    const s = edits[i];
    for (const [list, l, r] of [
      [ua, "a", "b"],
      [ub, "x", "y"],
    ] as const) {
      for (const [start, end] of list) {
        if (start >= s[r]) break;
        if (end <= s[l]) continue;
        const left = Math.min(
          s.a - (edits[i - 1]?.b ?? 0),
          Math.max(0, s[l] - start),
        );
        const right = Math.min(
          (edits[i + 1]?.a ?? a.length) - s.b,
          Math.max(0, end - s[r]),
        );
        s.a -= left;
        s.x -= left;
        s.b += right;
        s.y += right;
      }
    }
  }
  return sentences(merge(edits), a, b, o.grain === "sentence" ? 0 : o.sentence);
}

export function sentences(
  edits: Span[],
  a: string[],
  b: string[],
  threshold: number,
) {
  if (!edits.length) return [];
  const out: Span[] = [];
  let x = 0,
    start = 0,
    idx = 0;
  function sentenceEnd(from: number) {
    let y = from + 1;
    while (y < b.length && !/[。！？]/.test(b[y - 1])) y++;
    while (y < b.length && /[。！？」』）】]/.test(b[y])) y++;
    return y;
  }
  while (x < b.length) {
    let y = sentenceEnd(x);
    // Whole sentences removed before the next surviving sentence have no
    // counterpart on the right. Do not count them against that sentence.
    const removed = edits[idx];
    if (
      removed &&
      removed.x === x &&
      removed.y === x &&
      removed.a === start &&
      /[。！？」』）】]/.test(a[removed.b - 1])
    ) {
      out.push(removed);
      start = removed.b;
      idx++;
    }
    const first = idx;
    let deleted = 0,
      added = 0;
    while (idx < edits.length) {
      const s = edits[idx];
      if (
        s.x >= y &&
        (y < b.length || (s.x === s.y && /[。！？」』）】]/.test(b[y - 1])))
      )
        break;
      // Keep a replacement spanning a boundary intact.
      while (y < s.y) y = sentenceEnd(y);
      deleted += s.b - s.a;
      added += s.y - s.x;
      idx++;
    }
    const end = start + y - x + deleted - added;
    if (deleted + added > threshold * (end - start + y - x))
      out.push({ a: start, b: end, x, y });
    else out.push(...edits.slice(first, idx));
    start = end;
    x = y;
  }
  return out.concat(edits.slice(idx));
}
export function compareTokens(
  A: Tokens,
  B: Tokens,
  o: Options,
  timeout: number,
  whole = false,
) {
  const a = A.g,
    b = B.g;
  const diff =
    whole || timeout <= 0
      ? undefined
      : diffArrays(a, b, { timeout: Math.ceil(timeout) });
  let i = 0,
    j = 0;
  const raw: Span[] = [];
  if (!diff) raw.push({ a: 0, b: a.length, x: 0, y: b.length });
  else
    for (const part of diff) {
      const n = part.count;
      if (!part.added && !part.removed) {
        i += n;
        j += n;
        continue;
      }
      let p = raw.at(-1);
      if (!p || p.b !== i || p.y !== j) {
        p = { a: i, b: i, x: j, y: j };
        raw.push(p);
      }
      if (part.added) p.y = j += n;
      else p.b = i += n;
    }
  const spans = o.grain === "char" || !diff ? raw : cleanup(raw, a, b, o);
  return {
    simple: !diff && !whole,
    added: raw.reduce((n, s) => n + count(b.slice(s.x, s.y)), 0),
    deleted: raw.reduce((n, s) => n + count(a.slice(s.a, s.b)), 0),
    spans: spans.map((s) => ({
      a: A.offsets[s.a],
      b: A.offsets[s.b],
      x: B.offsets[s.x],
      y: B.offsets[s.y],
    })),
  };
}
