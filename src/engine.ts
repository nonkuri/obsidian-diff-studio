import { diffArrays } from "diff";
import {
  compareTokens,
  count,
  normalize,
  score,
  tokens,
  type Span,
  type Tokens,
} from "./inline";
import { defaults, editorText, type Options } from "./options";

type Line = { raw: string; key: string; at: number; end: number; num: number };
export type Row = {
  left: number[];
  right: number[];
  kind: "equal" | "replace" | "delete" | "add" | "split" | "join";
  changes: Span[];
};
export type Result = {
  rows: Row[];
  hunks: [number, number][];
  added: number;
  deleted: number;
  simple: boolean;
  front: [number, number];
};

function lines(text: string, o: Options) {
  const raw = text.split("\n");
  const front =
    o.yaml && raw[0].trimEnd() === "---"
      ? Math.max(
          0,
          raw.findIndex((s, i) => i > 0 && /^(---|\.\.\.)\s*$/.test(s)) + 1,
        )
      : 0;
  let at = 0;
  const all = raw.map((s, i) => {
    const line = {
      raw: o.trim ? s.trimEnd() : s,
      key: normalize(s, o),
      at,
      end: at + s.length,
      num: i + 1,
    };
    at += s.length + 1;
    return line;
  });
  return {
    front,
    body: all.slice(front).filter((l) => !o.blanks || l.key !== ""),
  };
}

// Unique paragraph anchors, selected by longest increasing subsequence.
function anchors(a: Line[], b: Line[], deadline: number) {
  function unique(lines: Line[]) {
    const map = new Map<string, number>();
    lines.forEach(({ key }, i) => map.set(key, map.has(key) ? -1 : i));
    return map;
  }
  const A = unique(a),
    B = unique(b);
  type Node = { i: number; j: number; prev?: Node };
  const tails: Node[] = [];
  for (const [key, i] of A) {
    const j = B.get(key) ?? -1;
    if (i < 0 || j < 0) continue;
    let l = 0,
      r = tails.length;
    while (l < r) {
      const m = (l + r) >> 1;
      if (tails[m].j < j) l = m + 1;
      else r = m;
    }
    tails[l] = { i, j, prev: tails[l - 1] };
  }
  const points: Node[] = [];
  for (let p = tails.at(-1); p; p = p.prev) points.push(p);
  points.reverse().push({ i: a.length, j: b.length });
  let x = 0,
    y = 0;
  const matches: [number, number][] = [];
  for (const { i, j } of points) {
    if (x < i && y < j) {
      const diff = diffArrays(
        a.slice(x, i).map((l) => l.key),
        b.slice(y, j).map((l) => l.key),
        {
          timeout: Math.max(1, Math.min(150, deadline - performance.now())),
          maxEditLength: 4000,
        },
      );
      if (diff)
        for (const d of diff) {
          if (d.added) y += d.count;
          else if (d.removed) x += d.count;
          else for (let k = 0; k < d.count; k++) matches.push([x++, y++]);
        }
    }
    matches.push([i, j]);
    x = i + 1;
    y = j + 1;
  }
  return matches;
}

type Pair = [number, number];
function join(lines: Line[]) {
  return lines.map((l) => l.raw).join("\n");
}
// Map cached offsets in the compact comparison text back to the source.
// A change can cross ignored spaces or blank lines. Keep these gaps unmarked.
function sourceRanges(lines: Line[], from: number, to: number) {
  if (lines.length === 1) return [[lines[0].at + from, lines[0].at + to]];
  const ranges: number[][] = [];
  let offset = 0;
  function add(start: number, end: number) {
    if (end <= start) return;
    const prev = ranges.at(-1);
    if (prev?.[1] === start) prev[1] = end;
    else ranges.push([start, end]);
  }
  for (const line of lines) {
    const end = offset + line.raw.length;
    if (from === to && from <= end) {
      const at = line.at + from - offset;
      return [[at, at]];
    }
    add(
      line.at + Math.max(0, from - offset),
      line.at + Math.min(to, end) - offset,
    );
    if (to <= end) break;
    if (from <= end) add(line.end, line.end + 1);
    offset = end + 1;
  }
  return ranges;
}
function memo<T>(
  map: Map<string, T>,
  key: string,
  create: () => T,
  limit: number,
) {
  let value = map.get(key);
  if (value === undefined) {
    if (map.size >= limit) map.delete(map.keys().next().value!);
    value = create();
    map.set(key, value);
  }
  return value;
}
export type WorkerRequest = {
  generation: number;
  left: string;
  right: string;
  options: Options;
};
export type WorkerReply =
  | { generation: number; result: Result; error?: undefined }
  | { generation: number; error: string; result?: undefined };
export class DiffEngine {
  private scores = new Map<string, number>();
  private cache = new Map<string, ReturnType<typeof compareTokens>>();
  private config = "";
  compare(left: string, right: string, o: Options = defaults): Result {
    const config = JSON.stringify([
      o.trim,
      o.width,
      o.spaces,
      o.grain,
      o.sentence,
      o.ruby,
      o.similarity,
    ]);
    if (this.config !== config) {
      this.scores.clear();
      this.cache.clear();
      this.config = config;
    }
    const deadline = performance.now() + 1000;
    const A = lines(editorText(left), o),
      B = lines(editorText(right), o);
    const result: Result = {
      rows: [],
      hunks: [],
      added: 0,
      deleted: 0,
      simple: false,
      front: [A.front, B.front],
    };
    const pool = new Map<string, Tokens>();
    const tok = (s: string) => memo(pool, s, () => tokens(s, o), 2200);
    const push = (a: Line[], b: Line[], equal = false, whole = false) => {
      const row: Row = {
        left: a.map((l) => l.num),
        right: b.map((l) => l.num),
        kind: equal
          ? "equal"
          : !a.length
            ? "add"
            : !b.length
              ? "delete"
              : a.length > 1
                ? "join"
                : b.length > 1
                  ? "split"
                  : "replace",
        changes: [],
      };
      result.rows.push(row);
      if (equal) return;
      const x = join(a),
        y = join(b);
      if (!a.length || !b.length) {
        if (a.length) result.deleted += count(tok(x).g);
        else result.added += count(tok(y).g);
      } else {
        const key = JSON.stringify([x, y, whole]);
        const data = memo(
          this.cache,
          key,
          () => {
            const start = performance.now();
            const d = compareTokens(
              tok(x),
              tok(y),
              o,
              Math.min(200, deadline - start),
              whole,
            );
            if (!whole && performance.now() - start > 200)
              return { ...compareTokens(tok(x), tok(y), o, 0), simple: true };
            return d;
          },
          2000,
        );
        if (data.simple) {
          result.simple = true;
          this.cache.delete(key);
        }
        result.added += data.added;
        result.deleted += data.deleted;
        for (const s of data.spans) {
          const left = sourceRanges(a, s.a, s.b),
            right = sourceRanges(b, s.x, s.y);
          let l = left[0][0],
            r = right[0][0];
          for (let i = 0; i < Math.max(left.length, right.length); i++) {
            const [startA, endA] = left[i] ?? [l, l],
              [startB, endB] = right[i] ?? [r, r];
            row.changes.push({ a: startA, b: endA, x: startB, y: endB });
            l = endA;
            r = endB;
          }
        }
      }
    };
    const align = (a: Line[], b: Line[]) => {
      const m = a.length,
        n = b.length;
      const start = performance.now();
      const fallback = () => {
        if (m && n) result.simple = true;
        for (const l of a) push([l], []);
        for (const r of b) push([], [r]);
      };
      if (!m || !n || Math.max(m, n) > 500 || start > deadline)
        return fallback();
      const similarity = (x: string, y: string, min: number) => {
        const dice = performance.now() - start > 200;
        if (dice) result.simple = true;
        const key = JSON.stringify([x, y, min]);
        if (dice)
          return this.scores.get(key) ?? score(tok(x), tok(y), min, true);
        return memo(
          this.scores,
          key,
          () => score(tok(x), tok(y), min, false),
          12000,
        );
      };
      if (m === 1 && n === 1)
        return push(a, b, false, similarity(a[0].raw, b[0].raw, 0.2) < 0.2);
      const width = n + 1;
      const dp = new Float64Array((m + 1) * width),
        step = new Uint8Array(dp.length);
      const candidates = new Float64Array(dp.length);
      const near = (i: number, j: number) =>
        m * n <= 2500 || Math.abs((i * n) / m - j) <= 20;
      for (let i = 1; i <= m; i++)
        for (let j = 1; j <= n; j++)
          if (near(i, j)) {
            if (performance.now() > deadline) return fallback();
            candidates[i * width + j] = similarity(
              a[i - 1].raw,
              b[j - 1].raw,
              Math.min(0.5, o.similarity),
            );
          }
      for (let i = 1; i <= m; i++)
        for (let j = 1; j <= n; j++) {
          const k = i * width + j;
          step[k] = dp[k - 1] >= dp[k - width] ? 1 : 4;
          dp[k] = Math.max(dp[k - 1], dp[k - width]);
          if (!near(i, j)) continue;
          if (performance.now() > deadline) return fallback();
          const take = (l: number, r: number, s: number) => {
            const sum = dp[k - width * l - r] + s;
            if (sum > dp[k]) {
              step[k] = l * 4 + r;
              dp[k] = sum;
            }
          };
          if (candidates[k] >= o.similarity) take(1, 1, candidates[k]);
          for (const [l, r] of [
            [1, 2],
            [2, 1],
            [1, 3],
            [3, 1],
          ]) {
            if (i < l || j < r) continue;
            let best = candidates[k];
            for (let t = 1; t < Math.max(l, r); t++)
              best = Math.max(best, candidates[k - t * (l > 1 ? width : 1)]);
            if (best > 0.9000001) continue;
            const min = Math.max(0.6, best + 0.1);
            const s = similarity(
              a
                .slice(i - l, i)
                .map((v) => v.key)
                .join(""),
              b
                .slice(j - r, j)
                .map((v) => v.key)
                .join(""),
              min,
            );
            if (s + 1e-9 >= min) take(l, r, s);
          }
        }
      const pairs: Pair[] = [];
      let i = m,
        j = n;
      while (i || j) {
        const code = !i ? 1 : !j ? 4 : step[i * width + j];
        const l = code >> 2,
          r = code % 4;
        pairs.push([l, r]);
        i -= l;
        j -= r;
      }
      for (const [l, r] of pairs.reverse()) {
        push(a.slice(i, i + l), b.slice(j, j + r));
        i += l;
        j += r;
      }
    };
    let i = 0,
      j = 0;
    for (const [p, q] of anchors(A.body, B.body, deadline)) {
      if (p !== i || q !== j) {
        const first = result.rows.length;
        align(A.body.slice(i, p), B.body.slice(j, q));
        result.hunks.push([first, result.rows.length]);
      }
      if (p < A.body.length) push([A.body[p]], [B.body[q]], true);
      i = p + 1;
      j = q + 1;
    }
    return result;
  }
}
