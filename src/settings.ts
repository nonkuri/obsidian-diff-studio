import { App, PluginSettingTab, Setting } from "obsidian";
import type Studio from "./main";
import { button, run } from "./dialogs";
import { compile } from "./versions";
import { grains, presets, half, type Options, type Rule } from "./options";

export class StudioSettings extends PluginSettingTab {
  constructor(
    app: App,
    readonly studio: Studio,
  ) {
    super(app, studio);
  }
  display() {
    renderSettings(this.containerEl, this.studio);
  }
}

export function renderSettings(
  el: HTMLElement,
  p: Studio,
  sampleName = "第3章 ver001.md",
  folderPath = "",
) {
  el.empty();
  const o = p.options;
  const redraw = () => renderSettings(el, p, sample.value, folder.value);
  const save = (refresh = false) => {
    run(async () => {
      await p.update();
      if (refresh) redraw();
      else preview();
    });
  };
  const section = (name: string) => new Setting(el).setName(name).setHeading();
  function toggle(key: keyof Options, title: string) {
    new Setting(el).setName(title).addToggle((t) =>
      t.setValue(Boolean(o[key])).onChange((v) => {
        Object.assign(o, { [key]: v });
        save();
      }),
    );
  }
  function select(
    key: {
      [K in keyof Options]: Options[K] extends string ? K : never;
    }[keyof Options],
    title: string,
    choices: Record<string, string>,
  ) {
    new Setting(el).setName(title).addDropdown((d) =>
      d
        .addOptions(choices)
        .setValue(o[key])
        .onChange((v) => {
          Object.assign(o, { [key]: v });
          save();
        }),
    );
  }
  function number(
    key: keyof Options,
    title: string,
    min: number,
    max: number,
    scale = 1,
  ) {
    new Setting(el).setName(title).addText((t) => {
      t.inputEl.type = "number";
      t.inputEl.min = String(min);
      t.inputEl.max = String(max);
      t.setValue(String(Math.round(Number(o[key]) * scale)));
      t.inputEl.onchange = () => {
        const n = t.inputEl.valueAsNumber;
        if (!Number.isInteger(n) || n < min || n > max) {
          t.setValue(String(Math.round(Number(o[key]) * scale)));
          return;
        }
        Object.assign(o, { [key]: n / scale });
        save();
      };
    });
  }
  section("命名規則");
  const list = el.createDiv("ds-rules");
  for (const [i, r] of o.rules.entries()) {
    const row = list.createDiv("ds-controls");
    const enabled = row.createEl("input", {
      type: "checkbox",
      attr: { "aria-label": "有効" },
    });
    enabled.checked = r.enabled;
    enabled.onchange = () => {
      r.enabled = enabled.checked;
      save();
    };
    const kind = row.createEl("select");
    for (const [value, text] of Object.entries({
      template: "ひな形",
      number: "正規表現・数値",
      date: "正規表現・日時",
      string: "正規表現・文字列",
    }))
      kind.createEl("option", { text, value });
    kind.value = r.kind;
    const input = row.createEl("input", { type: "text", value: r.pattern });
    const warning = list.createDiv("ds-warning");
    function validate() {
      const edit = {
        ...r,
        pattern: input.value,
        kind: kind.value as Rule["kind"],
      };
      try {
        compile(edit, o);
        const pattern = edit.kind === "template" ? half(edit.pattern) : "";
        warning.setText(
          /\{原稿名\}[ _\u3000-]*\{番号/.test(pattern)
            ? "chapter3 や 第3話_2 のような名前も版と判定されます"
            : /\{番号(?::\d+)?\}[ _\u3000-]*\{原稿名\}/.test(pattern)
              ? "3chapter や 2_第3話 のような名前も版と判定されます"
              : "",
        );
        return edit;
      } catch (e) {
        warning.setText(String(e));
        return null;
      }
    }
    validate();
    input.oninput = () => validate();
    kind.onchange = input.onchange = () => {
      const edit = validate();
      if (edit) {
        Object.assign(r, edit);
        save();
      }
    };
    const move = (j: number) => {
      o.rules.splice(i, 1);
      o.rules.splice(j, 0, r);
      save(true);
    };
    button(row, "↑", () => move(i - 1)).disabled = i === 0;
    button(row, "↓", () => move(i + 1)).disabled = i === o.rules.length - 1;
    button(row, "削除", () => {
      o.rules.splice(i, 1);
      save(true);
    });
  }
  const more = el.createDiv("ds-controls");
  more.createSpan({ text: "よく使う形" });
  for (const pattern of presets)
    button(more, pattern, () => {
      o.rules.push({ pattern, enabled: true, kind: "template" });
      save(true);
    });
  toggle("ignoreCase", "大文字・小文字を区別しない");
  toggle("separators", "区切り文字の違いを無視する");
  select("plain", "版の印がないファイル", {
    exclude: "版系列に含めない",
    latest: "最新として扱う",
    oldest: "最古として扱う",
  });
  const sample = el.createEl("input", {
    type: "text",
    value: sampleName,
    attr: { "aria-label": "ファイル名を確認" },
  });
  const output = el.createEl("p");
  const folder = el.createEl("select", {
    attr: { "aria-label": "フォルダを確認" },
  });
  folder.createEl("option", { text: "フォルダを選んで確認", value: "" });
  for (const f of p.app.vault.getAllFolders(true))
    folder.createEl("option", { text: f.path, value: f.path });
  folder.value = folderPath;
  const table = el.createDiv("ds-table");
  function preview() {
    const parsed = p.resolver.parse(sample.value);
    output.setText(
      !parsed
        ? "対象外"
        : parsed.plain
          ? "印なし"
          : o.rules[parsed.rule].pattern +
            " ／ " +
            parsed.base +
            " ／ " +
            parsed.key,
    );
    table.empty();
    if (!folder.value) return;
    const names =
      p.app.vault.getFolderByPath(folder.value)?.children.map((f) => f.name) ??
      [];
    const seen = new Set<string>();
    for (const name of names) {
      const v = p.resolver.parse(name);
      if (!v || v.plain || seen.has(name)) continue;
      const { series } = p.resolver.resolve(name, names);
      for (const item of series) seen.add(item.name);
      table.createEl("p", {
        text:
          v.base +
          "（" +
          o.rules[v.rule].pattern +
          "）　" +
          series.map((v) => v.name).join(" → "),
      });
    }
  }
  sample.oninput = preview;
  folder.onchange = preview;
  preview();
  section("比較");
  toggle("yaml", "フロントマターを除外");
  toggle("trim", "行末の空白を無視");
  toggle("spaces", "全角／半角スペースの違いを無視");
  toggle("blanks", "空行の数の違いを無視");
  toggle("width", "全角／半角の英数字の違いを無視");
  select("grain", "既定の粒度", grains);
  number("similarity", "段落対応の類似度（%）", 0, 100, 100);
  number("sentence", "文全体を置換する変更率（%）", 0, 100, 100);
  toggle("ruby", "ルビ・傍点記法をひとかたまりで扱う");
  section("表示");
  select("displayMode", "表示モード", {
    auto: "自動",
    split: "左右表示",
    inline: "インライン表示",
  });
  number("narrow", "自動でインライン表示に切り替える幅（px）", 0, 5000);
  toggle("swapSides", "左右を入れ替える（左に比較対象、右に基準版）");
  toggle("blue", "青／橙の配色");
  toggle("lines", "取り消し線・下線を付ける");
  select("whitespace", "空白の可視化", {
    changes: "変更部分のみ",
    all: "すべて",
    none: "表示しない",
  });
  toggle("fold", "未変更部分を折りたたむ");
  number("context", "前後に残す段落数", 0, 1000);
  toggle("paper", "原稿用紙換算を表示");
  section("編集");
  number("delay", "差分の再計算まで（ms）", 0, 60000);
  number("saveDelay", "自動保存まで（ms）", 0, 60000);
}
