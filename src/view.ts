import {
  ItemView,
  Modal,
  Notice,
  TFile,
  type WorkspaceLeaf,
  type ViewStateResult,
} from "obsidian";
import Studio, { sibling } from "./main";
import { PairEditor } from "./editor";
import { EditSession } from "./session";
import { editorText, grains, type Grain } from "./options";
import { ask, button, compareExternal, renderLegend, run } from "./dialogs";
import { renderSettings } from "./settings";
import type { Result } from "./engine";

export const TYPE = "diff-studio";
export class DiffView extends ItemView {
  file?: TFile;
  base?: TFile;
  editor?: PairEditor;
  private session?: EditSession;
  private grain: Grain;
  private controls!: HTMLElement;
  private messages!: HTMLElement;
  private stats!: HTMLElement;
  private status!: HTMLElement;
  private labels!: HTMLElement;
  private last = "";
  private serial = 0;
  private loadingBase?: TFile;
  private changed = false;
  private discarded = false;
  recovery?: { file: TFile; base: TFile; session: EditSession; text: string };
  private ready = false;
  constructor(
    leaf: WorkspaceLeaf,
    readonly plugin: Studio,
  ) {
    super(leaf);
    this.icon = "git-compare";
    this.grain = plugin.options.grain;
  }
  getViewType() {
    return TYPE;
  }
  getDisplayText() {
    return this.file ? "差分 · " + this.file.basename : "Diff Studio";
  }
  updateTitle() {
    // Some Obsidian releases expose this hook without public typings.
    (
      this.leaf as WorkspaceLeaf & { updateHeader?: () => void }
    ).updateHeader?.();
  }
  getState() {
    return { left: this.base?.path, right: this.file?.path, grain: this.grain };
  }
  async setState(
    state: { left: string; right: string; grain?: Grain },
    result: ViewStateResult,
  ) {
    if (this.editor && state.right === this.file?.path) {
      const base = this.app.vault.getFileByPath(state.left);
      if (base && base !== this.base) await this.selectBase(base);
      return;
    }
    if (this.editor) await this.detach();
    await super.setState(state, result);
    this.contentEl.empty();
    this.contentEl.addClass("ds-root");
    const v = this.app.vault;
    const recovery = this.recovery;
    this.recovery = undefined;
    const file = recovery?.file ?? v.getFileByPath(state.right),
      base = recovery?.base ?? v.getFileByPath(state.left);
    if (
      !file ||
      !base ||
      file === base ||
      file.extension !== "md" ||
      base.extension !== "md"
    ) {
      this.contentEl.createEl("p", {
        text: "比較するファイルが見つかりません",
      });
      if (file)
        button(this.contentEl, "比較するファイルを選ぶ", () =>
          this.plugin.chooseBase(file),
        );
      return;
    }
    this.file = file;
    this.base = base;
    this.grain = state.grain ?? this.plugin.options.grain;
    const [s, left] = recovery
      ? ([recovery.session, recovery.text] as const)
      : await Promise.all([this.plugin.acquire(file), v.read(base)]);
    this.session = s;
    const header = this.contentEl.createDiv("ds-header");
    this.controls = header.createDiv("ds-controls");
    const line = header.createDiv("ds-info");
    const summary = line.createDiv("ds-summary");
    this.stats = summary.createSpan({ text: "比較中…" });
    this.status = summary.createSpan();
    renderLegend(line);
    this.messages = header.createDiv("ds-messages");
    this.labels = this.contentEl.createDiv("ds-labels");
    this.editor = new PairEditor(
      this.contentEl.createDiv("ds-editors"),
      editorText(left),
      s.text,
      s,
      { ...this.plugin.options, grain: this.grain },
      (r) => this.report(r),
      () => run(() => this.plugin.syncMode(file, s)),
    );
    this.plugin.views.add(this);
    s.listeners.add(this.onSession);
    this.ready = true;
    this.refresh();
  }
  private report(r: Result | string) {
    if (typeof r === "string") {
      this.stats.setText("比較できませんでした " + r);
      return;
    }
    const delta = r.added - r.deleted,
      sign = delta > 0 ? "+" : "";
    const sheets =
      delta && Math.abs(delta) < 20
        ? (delta > 0 ? "+" : "−") + "0.1 枚未満"
        : sign + (delta / 400).toFixed(1) + " 枚";
    this.stats.setText(
      "変更 " +
        r.hunks.length +
        " か所　+" +
        r.added +
        " 字 −" +
        r.deleted +
        " 字　差引 " +
        sign +
        delta +
        " 字" +
        (this.plugin.options.paper ? " （原稿用紙 " + sheets + "）" : "") +
        (r.simple ? "　簡易表示" : ""),
    );
  }
  configure() {
    this.editor?.configure({ ...this.plugin.options, grain: this.grain });
  }
  cycle() {
    this.grain = (
      { word: "sentence", sentence: "char", char: "word" } as const
    )[this.grain];
    this.configure();
    this.refresh();
    this.app.workspace.requestSaveLayout();
  }
  revert() {
    if (!this.editor?.revert())
      new Notice("編集できる変更箇所にカーソルを置いてください");
  }
  async selectBase(file: TFile, changed = false) {
    if (file === this.file || file.extension !== "md") return;
    const id = ++this.serial;
    this.loadingBase = file;
    this.editor?.invalidate();
    let text: string;
    try {
      text = await this.app.vault.read(file);
    } catch (e) {
      if (id !== this.serial || !this.ready) return;
      this.editor?.schedule(0);
      throw e;
    } finally {
      if (id === this.serial) this.loadingBase = undefined;
    }
    if (id !== this.serial || !this.ready) return;
    this.base = file;
    this.changed = changed;
    this.editor?.setBase(editorText(text));
    this.refresh();
    if (!changed) this.app.workspace.requestSaveLayout();
  }
  async reloadBase(changed: boolean) {
    if (!this.base || (this.loadingBase && this.loadingBase !== this.base))
      return;
    await this.selectBase(this.base, changed);
  }
  private onSession = () => {
    const s = this.session!;
    const key = [
      s.status,
      s.following,
      s.dirty,
      s.backupFailed,
      s.failure,
      s.switching,
      s.canEdit(this.editor),
    ].join("|");
    if (key !== this.last) {
      this.last = key;
      this.refresh();
    }
  };
  private latest() {
    const file = this.file!;
    const open = (f: TFile) =>
      this.base &&
      this.base !== f &&
      this.app.vault.getFileByPath(this.base.path) === this.base
        ? this.plugin.open(f, this.base)
        : this.plugin.previous(f);
    return this.plugin.openLatest(file, open);
  }
  syncScroll() {
    this.editor?.followScroll(
      this.file && this.session?.following
        ? this.plugin.scrollSource(this.file)
        : undefined,
    );
  }
  refresh() {
    if (!this.ready || !this.file || !this.base || !this.session) return;
    const f = this.file,
      b = this.base,
      s = this.session,
      p = this.plugin,
      v = this.app.vault;
    const series = p.series(f);
    this.syncScroll();
    const row = this.controls;
    row.empty();
    const position = series.series.length
      ? series.editable
        ? "最新"
        : series.series.length +
          " 版中 " +
          (series.series.findIndex((x) => x.name === f.name) + 1) +
          " 版目"
      : "";
    row.createEl("strong", {
      text: f.name + (position ? "（" + position + "）" : ""),
    });
    row.createSpan({ text: "基準版" });
    const select = row.createEl("select", {
      attr: { "aria-label": "基準版の選択" },
    });
    const paths = new Set(series.choices.map((x) => sibling(f, x.name)));
    paths.add(b.path);
    paths.add(f.path);
    for (const path of paths) {
      const item = select.createEl("option", {
        text: path.split("/").pop(),
        value: path,
      });
      item.disabled = path === f.path;
      item.selected = path === b.path;
    }
    select.createEl("option", { text: "他のファイルを選ぶ…", value: "" });
    select.onchange = () => {
      const file = v.getFileByPath(select.value);
      select.value = b.path;
      if (file) run(() => this.selectBase(file));
      else p.chooseBase(f, (base) => this.selectBase(base));
    };
    const grain = row.createEl("select", { attr: { "aria-label": "粒度" } });
    for (const [key, text] of Object.entries(grains))
      grain.createEl("option", { value: key, text });
    grain.value = this.grain;
    grain.onchange = () => {
      this.grain = grain.value as Grain;
      this.configure();
      this.app.workspace.requestSaveLayout();
    };
    const settings = button(row, "⚙", () => {
      const modal = new Modal(this.app);
      modal.titleEl.setText("Diff Studio");
      renderSettings(modal.contentEl, p);
      modal.open();
    });
    settings.title = "設定";
    button(row, "↑", () => this.editor?.navigate(-1)).title = "前の変更へ";
    button(row, "↓", () => this.editor?.navigate(1)).title = "次の変更へ";
    this.labels.empty();
    this.labels.createSpan({ text: b.name + "（読み取り専用）" });
    this.labels.createSpan({
      text: f.name + (s.canEdit(this.editor) ? "" : "（読み取り専用）"),
    });
    this.status.setText(
      s.status === "deleted"
        ? "⚠ 削除済み"
        : s.status === "old"
          ? "読み取り専用"
          : s.status === "failed"
            ? "⚠ 保存失敗"
            : s.status === "conflict"
              ? "⚠ 競合（自動保存停止中）"
              : s.following
                ? "追従表示（通常エディタで編集）"
                : s.dirty
                  ? "○ 未保存"
                  : "● 保存済み",
    );
    const m = this.messages;
    m.empty();
    const msg = (text: string) => m.createDiv({ text });
    if (series.duplicate) msg("同じ版番号のファイルが複数あります");
    if (v.getFileByPath(b.path) !== b) msg("基準版のファイルが削除されました");
    else if (this.changed) msg("基準版のファイルが変更されました");
    if (s.backupFailed)
      msg(
        "退避ファイルを作成できませんでした。別名で保存してください",
      ).addClass("ds-danger");
    if (s.waiting && p.markdown(f).length)
      msg(
        "通常エディタにはディスク上の内容が表示されています。ここにある未保存の内容とは異なります",
      );
    if (s.status === "deleted") {
      msg("このファイルは削除されました");
      button(m, "元の名前で保存し直す", () => this.saveAs(f.path)).disabled =
        !!v.getAbstractFileByPath(f.path);
      button(m, "閉じる", async () => {
        const version = s.version;
        if (await ask(this.app, "内容を破棄して閉じますか？", ["閉じる"])) {
          await s.resolve(undefined, version);
          this.discarded = true;
          this.leaf.detach();
        }
      });
    } else if (s.status === "old") {
      msg(
        "このファイルは最新版ではありません（最新: " +
          series.latest.map((v) => v.name).join("、") +
          "）",
      );
      button(m, "最新版で開く", () => this.latest());
      if (s.dirty) button(m, "未保存の内容を捨てる", () => this.discard());
    } else if (s.status === "conflict") {
      msg("このファイルは外部で変更されました");
      button(m, "外部の内容と見比べる", () =>
        compareExternal(
          this.app,
          editorText(s.conflict ?? ""),
          s.text,
          p.options,
        ),
      );
      button(m, "ディスクの内容を読み込む", () => this.discard());
      button(m, "この内容で上書きする", async () => {
        const expected = s.conflict;
        if (
          expected !== null &&
          (await ask(this.app, "外部の変更を破棄しますか？", ["上書きする"]))
        ) {
          await s.save("overwrite", expected);
          if (s.status === "conflict")
            new Notice(
              "ディスクの内容が変わりました。もう一度確認してください",
            );
          await p.syncMode(f, s);
        }
      });
    } else if (s.status === "failed") {
      msg("保存できませんでした（" + s.failure + "）");
      button(m, "再試行", async () => {
        await s.save("retry");
        await p.syncMode(f, s);
      });
    } else if (s.following) {
      msg(
        "通常エディタで開いているため表示のみです。編集は通常エディタで行ってください",
      );
      button(m, "通常エディタを閉じてここで編集する", () => p.closeEditors(f));
    }
    if (s.waiting || s.status === "deleted")
      button(m, "別名で保存する", () => this.saveAs());
  }
  private async discard() {
    const s = this.session!,
      version = s.version;
    if (await ask(this.app, "未保存の内容を捨てますか？", ["捨てる"])) {
      await s.resolve(undefined, version);
      await this.plugin.syncMode(this.file!, s);
    }
  }
  private async saveAs(target?: string, version = this.session!.version) {
    const f = this.file!,
      s = this.session!;
    const path =
      target ??
      (await ask(
        this.app,
        "新しいファイルのパス",
        ["保存する"],
        f.path.slice(0, -3) + " コピー.md",
      ));
    if (!path) return;
    await s.resolve(path, version, !this.ready);
    if (s.status === "deleted") {
      const file = this.app.vault.getFileByPath(path);
      if (
        file &&
        this.ready &&
        this.base &&
        this.app.vault.getFileByPath(this.base.path) === this.base
      ) {
        this.discarded = true;
        this.leaf.detach();
        await this.plugin.open(file, this.base);
      }
    } else await this.plugin.syncMode(f, s);
  }
  private async detach() {
    this.ready = false;
    this.serial++;
    const s = this.session,
      f = this.file,
      b = this.base;
    const text = this.editor?.left.state.doc.toString() ?? "";
    this.editor?.destroy();
    this.editor = undefined;
    if (!s || !f || !b) return;
    s.listeners.delete(this.onSession);
    this.plugin.views.delete(this);
    this.loadingBase = undefined;
    const wasWaiting = s.waiting;
    await s.flush();
    if (
      s.dirty &&
      !this.plugin.closing &&
      !this.discarded &&
      !s.listeners.size
    ) {
      const version = s.version;
      const answer = wasWaiting
        ? await ask(this.app, "未保存の内容があります", [
            "別名で保存する",
            "未保存の内容を捨てる",
          ])
        : undefined;
      try {
        if (s.listeners.size || this.plugin.sessions.get(f) !== s) return;
        if (answer === "別名で保存する") await this.saveAs(undefined, version);
        if (answer === "未保存の内容を捨てる")
          await s.resolve(undefined, version, true);
      } catch (e) {
        new Notice(String(e));
      }
      if (s.dirty) {
        // ItemView.onClose cannot cancel the host's close. Reattach the live buffer.
        window.setTimeout(
          () =>
            run(async () => {
              if (
                this.plugin.closing ||
                s.listeners.size ||
                !s.dirty ||
                this.plugin.sessions.get(f) !== s
              )
                return;
              const leaf = this.app.workspace.getLeaf("tab");
              const view = new DiffView(leaf, this.plugin);
              view.recovery = { file: f, base: b, session: s, text };
              await leaf.open(view);
              await view.setState(
                { left: b.path, right: f.path, grain: this.grain },
                { history: false },
              );
              await this.app.workspace.revealLeaf(leaf);
            }),
          0,
        );
        return;
      }
    }
    this.plugin.release(f, s);
  }
  async onClose() {
    await this.detach();
  }
}
