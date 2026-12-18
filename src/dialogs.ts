import {
  App,
  Modal,
  FuzzySuggestModal,
  Notice,
  TFile,
  normalizePath,
} from "obsidian";
import { PairEditor } from "./editor";
import type { Options } from "./options";
export function run(action: () => unknown) {
  void Promise.resolve()
    .then(action)
    .catch((e) => new Notice(e instanceof Error ? e.message : String(e)));
}
export function button(el: HTMLElement, label: string, action: () => unknown) {
  const btn = el.createEl("button", { text: label });
  btn.onclick = () => run(action);
  return btn;
}
export function choose(
  app: App,
  files: TFile[],
  title: string,
  onPick: (file: TFile) => unknown,
) {
  class Picker extends FuzzySuggestModal<TFile> {
    getItems() {
      return files;
    }
    getItemText(f: TFile) {
      return f.path;
    }
    onChooseItem(f: TFile) {
      run(() => onPick(f));
    }
  }
  const picker = new Picker(app);
  picker.setPlaceholder(title);
  picker.open();
}
export function ask(
  app: App,
  title: string,
  choices: string[],
  value?: string,
) {
  return new Promise<string | undefined>((resolve) => {
    class Dialog extends Modal {
      onOpen() {
        this.titleEl.setText(title);
        const input =
          value === undefined
            ? null
            : this.contentEl.createEl("input", { type: "text", value });
        if (input) {
          input.style.width = "100%";
          input.select();
        }
        const row = this.contentEl.createDiv("modal-button-container");
        input?.addEventListener("keydown", (e) => {
          if (e.key !== "Enter" || e.isComposing || e.keyCode === 229) return;
          e.preventDefault();
          row.querySelector("button")?.click();
        });
        for (const label of choices)
          button(row, label, () => {
            if (input) {
              const path = normalizePath(input.value.trim());
              if (
                !path ||
                path.split("/").some((s) => s === ".." || s === "." || !s) ||
                /[\\:*?"<>|]/.test(path)
              ) {
                new Notice("ファイル名を確認してください");
                return;
              }
              resolve(/\.md$/i.test(path) ? path : path + ".md");
            } else resolve(label);
            this.close();
          });
        button(row, "キャンセル", () => this.close());
      }
      onClose() {
        resolve(undefined);
      }
    }
    new Dialog(app).open();
  });
}
export function renderLegend(parent: HTMLElement) {
  const legend = parent.createDiv({
    cls: "ds-legend",
    attr: { role: "group", "aria-label": "差分の凡例" },
  });
  legend.createSpan({ text: "凡例" });
  legend.createSpan({ cls: "ds-key-del ds-key-text", text: "− 削除" });
  legend.createSpan({ cls: "ds-key-add ds-key-text", text: "+ 追加" });
  legend.createSpan({ cls: "ds-key-del ds-key-whole", text: "− 段落削除" });
  legend.createSpan({ cls: "ds-key-add ds-key-whole", text: "+ 段落追加" });
  legend.createSpan({ cls: "ds-key-replaced", text: "~ 変更のある段落" });
}
export function compareExternal(
  app: App,
  left: string,
  right: string,
  o: Options,
) {
  class Preview extends Modal {
    editor?: PairEditor;
    onOpen() {
      this.modalEl.addClass("ds-preview");
      this.titleEl.setText("外部の内容と見比べる（読み取り専用）");
      renderLegend(this.contentEl);
      const labels = this.contentEl.createDiv("ds-labels");
      labels.createSpan({ text: "外部の内容" });
      labels.createSpan({ text: "未保存の内容" });
      this.editor = new PairEditor(
        this.contentEl.createDiv("ds-editors"),
        left,
        right,
        undefined,
        o,
        () => {},
      );
    }
    onClose() {
      this.editor?.destroy();
    }
  }
  new Preview(app).open();
}
