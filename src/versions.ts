import { half, type Options, type Rule } from "./options";
type Key = number | string;
type Version = {
  name: string;
  base: string;
  rule: number;
  key: Key;
  plain: boolean;
};
const escape = (s: string) => s.replace(/[.*+?^$()|[\]\\]/g, "\\$&");
const sep = /[ _\u3000-]+$/;
const token = /\{(番号(?::[1-9]\d?)?|稿|日付:[^{}]+)\}/gu;
const parts = /YYYY|MM|DD|HH|mm/g;
export function stamp(date: Date, format = "YYYYMMDD-HHmmss") {
  const fields: Record<string, number> = {
    YYYY: date.getFullYear(),
    MM: date.getMonth() + 1,
    DD: date.getDate(),
    HH: date.getHours(),
    mm: date.getMinutes(),
    ss: date.getSeconds(),
  };
  return format.replace(/YYYY|MM|DD|HH|mm|ss/g, (s) =>
    String(fields[s]).padStart(s.length, "0"),
  );
}
function dateKey(value: string, format: string) {
  const p: Record<string, number> = { YYYY: 2000, MM: 1, DD: 1, HH: 0, mm: 0 };
  for (const m of format.matchAll(parts))
    p[m[0]] = Number(value.slice(m.index, m.index + m[0].length));
  const d = new Date(Date.UTC(p.YYYY, p.MM - 1, p.DD, p.HH, p.mm));
  if (
    d.getUTCFullYear() !== p.YYYY ||
    d.getUTCMonth() !== p.MM - 1 ||
    d.getUTCDate() !== p.DD ||
    d.getUTCHours() !== p.HH ||
    d.getUTCMinutes() !== p.mm
  )
    return NaN;
  return Number(
    [p.YYYY, p.MM, p.DD, p.HH, p.mm]
      .map((n) => String(n).padStart(2, "0"))
      .join(""),
  );
}
function draft(s: string) {
  if (s === "初稿") return 1;
  if (s === "決定稿" || s === "最終稿") return Infinity;
  const n = s.replace(/^第|稿$/g, "");
  if (/^\d+$/.test(n)) return Number(n);
  const [a, b] = n.split("十");
  const digit = (v: string) => "〇一二三四五六七八九".indexOf(v);
  return b === undefined ? digit(a) : (digit(a) || 1) * 10 + digit(b);
}
export function compile(rule: Rule, o: Options) {
  const pat = half(rule.pattern.normalize("NFC"));
  const flags = o.ignoreCase ? "diu" : "du";
  if (rule.kind !== "template") {
    const re = new RegExp(pat, flags);
    if (!pat.includes("(?<base>") || !pat.includes("(?<ver>"))
      throw Error("base と ver の名前付きグループが必要です");
    return {
      re,
      parse: (v: string): Key =>
        rule.kind === "string"
          ? v
          : rule.kind === "date"
            ? /^\d{8}$/.test(v)
              ? dateKey(v, "YYYYMMDD")
              : Date.parse(v)
            : Number(v),
    };
  }
  const matches = [...pat.matchAll(token)];
  if (
    matches.length !== 1 ||
    pat.split("{原稿名}").length !== 2 ||
    /[\\/:*?"<>|{}]/.test(pat.replace(token, "").replace("{原稿名}", ""))
  )
    throw Error("原稿名と版の記号を1つずつ指定してください");
  const type = matches[0][1],
    format = type.slice(3);
  let ver = "\\d+",
    parse: (v: string) => number = Number;
  if (type === "稿") {
    ver =
      "(?:初稿|決定稿|最終稿|第?(?:\\d+|[一二三四五六七八九]?十[一二三四五六七八九]?|[一二三四五六七八九])稿)";
    parse = draft;
  } else if (type.startsWith("日付:")) {
    if (
      !format.match(parts) ||
      /[a-zA-Z\\/:*?"<>|]/.test(format.replace(parts, ""))
    )
      throw Error("日付の書式を確認してください");
    ver = escape(format).replace(parts, (k) => "\\d{" + k.length + "}");
    parse = (s) => dateKey(s, format);
  }
  const forward = pat.indexOf("{原稿名}") < matches[0].index;
  let [prefix, between, suffix] = pat.split(/\{[^{}]+\}/);
  if (o.separators)
    between = between.replace(forward ? /^[ _\u3000-]+/ : sep, "");
  const gap = o.separators ? "[ _　-]*" : "";
  const base = "(?<base>.+?)",
    version = "(?<ver>" + ver + ")";
  const body = forward
    ? base + gap + escape(between) + version
    : version + escape(between) + gap + base;
  return {
    re: new RegExp("^" + escape(prefix) + body + escape(suffix) + "$", flags),
    parse,
  };
}
const cmp = (a: Key, b: Key) => (a === b ? 0 : a < b ? -1 : 1);
export class VersionResolver {
  private rules;
  constructor(public o: Options) {
    this.rules = o.rules.map((r) => {
      try {
        return r.enabled ? compile(r, o) : null;
      } catch {
        return null;
      }
    });
  }
  private canonical(s: string) {
    return this.o.ignoreCase ? half(s).toLowerCase() : half(s);
  }
  parse(name: string): Version | null {
    if (!/\.md$/i.test(name) || name.startsWith("【退避】")) return null;
    const stem = name.slice(0, -3).normalize("NFC");
    for (const [rule, r] of this.rules.entries()) {
      const m = r?.re.exec(half(stem));
      if (!m?.groups?.base || !m.groups.ver || !r) continue;
      const key = r.parse(m.groups.ver);
      if (Number.isNaN(key)) continue;
      const [start, end] = m.indices!.groups!.base;
      return {
        name,
        base: stem.slice(start, end),
        key,
        rule,
        plain: false,
      };
    }
    return { name, base: stem, key: 0, rule: -1, plain: true };
  }
  resolve(name: string, names: string[]) {
    const file = this.parse(name);
    const all: Version[] = [];
    if (file)
      for (const other of new Set([...names, name])) {
        const v = this.parse(other);
        if (v && this.canonical(v.base) === this.canonical(file.base))
          all.push(v);
      }
    const marked = all
      .filter((v) => !v.plain)
      .sort(
        (a, b) => a.rule - b.rule || cmp(a.key, b.key) || cmp(a.name, b.name),
      );
    const priority = marked[0]?.rule ?? -1;
    for (const v of all)
      if (v.plain && this.o.plain !== "exclude") {
        v.rule = priority;
        v.key = this.o.plain === "latest" ? Infinity : -Infinity;
      }
    const current = all.find((v) => v.name === name);
    const order = (a: Version, b: Version) =>
      a.plain === b.plain
        ? cmp(a.key, b.key)
        : (a.plain ? 1 : -1) * (this.o.plain === "latest" ? 1 : -1);
    const choices = all
      .filter((v) => v.rule >= 0)
      .sort((a, b) => a.rule - b.rule || order(a, b) || cmp(a.name, b.name));
    const series = choices.filter((v) => v.rule === current?.rule);
    const latest = series.filter((v) => order(v, series.at(-1)!) === 0);
    const older = series.filter((v) => order(v, current!) < 0);
    const previous = older.filter((v) => order(v, older.at(-1)!) === 0);
    const duplicate = series.some(
      (v, i) => i > 0 && order(v, series[i - 1]) === 0,
    );
    return {
      current,
      choices,
      series,
      latest,
      previous,
      isOlder: (other: string) => older.some((v) => v.name === other),
      duplicate,
      marked,
      editable: !latest.length || latest.some((v) => v.name === name),
    };
  }
  next(name: string, names: string[], now = new Date()) {
    const {
      current: v,
      series,
      editable,
      marked,
      latest,
    } = this.resolve(name, names);
    if (!v) throw Error("版の作成対象外です");
    if (!editable)
      throw Error("最新版（" + latest[0].name + "）から作成してください");
    if (v.plain && this.o.plain === "exclude" && marked.length)
      throw Error(
        "このファイルは版として扱われていません（設定: 印のないファイルを含めない）",
      );
    const i =
      v.rule < 0
        ? this.rules.findIndex(
            (r, i) => r && this.o.rules[i].kind === "template",
          )
        : v.rule;
    const rule = this.o.rules[i];
    if (!rule || rule.kind !== "template")
      throw Error("作成に使えるひな形がありません");
    const max = Number(series.filter((v) => !v.plain).at(-1)?.key ?? 0);
    if (max === Infinity) throw Error("決定稿（最終稿）の次の版は作れません");
    if (!Number.isSafeInteger(max + 1)) throw Error("版番号が大きすぎます");
    const next =
      rule.pattern
        .replace(/\{[^{}]+\}/gu, half)
        .replace(token, (_, t: string) =>
          t === "稿"
            ? "第" + (max + 1) + "稿"
            : t.startsWith("日付:")
              ? stamp(now, t.slice(3))
              : String(max + 1).padStart(Number(t.split(":")[1] ?? 1), "0"),
        )
        .replace("{原稿名}", () => v.base) + ".md";
    if (names.includes(next)) throw Error("同じ名前のファイルがすでにあります");
    const parsed = this.parse(next);
    if (
      !parsed ||
      parsed.rule !== i ||
      this.canonical(parsed.base) !== this.canonical(v.base) ||
      Number(parsed.key) <= max
    )
      throw Error(
        "作成する名前が次の版になりません。命名規則と日時を確認してください",
      );
    return { name: next, keepRight: v.plain && this.o.plain === "latest" };
  }
}
export type Series = ReturnType<VersionResolver["resolve"]>;
