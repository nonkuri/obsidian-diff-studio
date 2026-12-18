export type Grain = "char" | "word" | "sentence";
export const grains = { char: "文字", word: "単語", sentence: "文" };
export const presets = [
  "{原稿名} ver{番号:3}",
  "{原稿名}_v{番号}",
  "{原稿名} ({番号})",
  "{原稿名}_{稿}",
  "{原稿名}_{日付:YYYYMMDD}",
  "{原稿名}_{日付:YYYY-MM-DD_HHmm}",
];
export type Rule = {
  pattern: string;
  enabled: boolean;
  kind: "template" | "number" | "date" | "string";
};
export const defaults = {
  rules: [{ pattern: presets[0], enabled: true, kind: "template" }] as Rule[],
  ignoreCase: true,
  separators: true,
  plain: "latest" as "exclude" | "latest" | "oldest",
  yaml: true,
  trim: true,
  spaces: false,
  blanks: false,
  width: false,
  grain: "word" as Grain,
  similarity: 0.5,
  sentence: 0.6,
  ruby: true,
  displayMode: "auto" as "auto" | "split" | "inline",
  swapSides: false,
  blue: false,
  lines: false,
  whitespace: "changes" as "all" | "changes" | "none",
  fold: false,
  context: 3,
  paper: true,
  narrow: 700,
  delay: 250,
  saveDelay: 1000,
};
export type Options = typeof defaults;
export function loadOptions(saved?: Partial<Options> | null): Options {
  return {
    ...defaults,
    ...saved,
    rules: (saved?.rules ?? defaults.rules).map((rule) => ({ ...rule })),
  };
}
export const half = (s: string) =>
  s.replace(/[０-９Ａ-Ｚａ-ｚ]/g, (c) =>
    String.fromCharCode(c.charCodeAt(0) - 0xfee0),
  );
export const editorText = (s: string) =>
  s.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
export function serialize(text: string, source: string) {
  return (
    (source.startsWith("\uFEFF") ? "\uFEFF" : "") +
    (source.includes("\r\n") ? text.replace(/\n/g, "\r\n") : text)
  );
}
