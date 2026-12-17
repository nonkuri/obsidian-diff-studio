import {
  MarkdownView,
  Notice,
  Plugin,
  TFile,
  normalizePath,
  type WorkspaceLeaf,
} from "obsidian";
import { EditSession, type Storage } from "./session";
import { defaults, editorText, type Options } from "./options";
import { VersionResolver } from "./versions";
import { DiffView, TYPE } from "./view";
import { StudioSettings } from "./settings";
import { ask, choose, run } from "./dialogs";

export const sibling = (file: TFile, name: string) =>
  normalizePath((file.parent?.path ?? "") + "/" + name);
export default class Studio extends Plugin {
  options: Options = { ...defaults };
  resolver = new VersionResolver(this.options);
  sessions = new Map<TFile, EditSession>();
  views = new Set<DiffView>();
  private opening = new Map<TFile, Promise<EditSession>>();
  private following = new Map<TFile, string>();
  closing = false;
  async onload() {
    this.options = { ...defaults, ...(await this.loadData()) };
    this.resolver = new VersionResolver(this.options);
    this.registerView(TYPE, (leaf) => new DiffView(leaf, this));
    this.addSettingTab(new StudioSettings(this.app, this));
    const { workspace: w, vault: v } = this.app;
    const active = () => w.getActiveViewOfType(DiffView);
    const actions = [
      ["previous", "前の版と比較", (f: TFile) => this.previous(f)],
      ["choose", "ファイルを選んで比較", (f: TFile) => this.chooseBase(f)],
      ["next-version", "次の版を作成", (f: TFile) => this.next(f, active())],
    ] as const;
    for (const [id, name, fn] of actions)
      this.addCommand({
        id,
        name,
        checkCallback: (checking) => {
          const f = active()?.file ?? w.getActiveFile();
          if (!f || f.extension !== "md") return false;
          if (!checking) run(() => fn(f));
          return true;
        },
      });
    for (const [id, name, fn] of [
      ["next-change", "次の変更へ", (v: DiffView) => v.editor?.navigate(1)],
      [
        "previous-change",
        "前の変更へ",
        (v: DiffView) => v.editor?.navigate(-1),
      ],
      ["grain", "粒度の切替", (v: DiffView) => v.cycle()],
      ["revert", "この変更を元に戻す", (v: DiffView) => v.revert()],
    ] as const)
      this.addCommand({
        id,
        name,
        checkCallback: (checking) => {
          const view = active();
          if (!view) return false;
          if (!checking) fn(view);
          return true;
        },
      });
    this.addRibbonIcon("git-compare", "前の版と比較", () => {
      const f = active()?.file ?? w.getActiveFile();
      if (f?.extension === "md") run(() => this.previous(f));
    });
    this.registerEvent(
      w.on("file-menu", (menu, file) => {
        if (file instanceof TFile && file.extension === "md")
          for (const [, name, fn] of actions)
            menu.addItem((item) =>
              item
                .setTitle(name)
                .setIcon("git-compare")
                .onClick(() => run(() => fn(file))),
            );
      }),
    );
    this.registerEvent(
      w.on("files-menu", (menu, files) => {
        const [a, b] = files;
        if (
          files.length !== 2 ||
          !(a instanceof TFile && b instanceof TFile) ||
          a.extension !== "md" ||
          b.extension !== "md"
        )
          return;
        menu.addItem((item) =>
          item
            .setTitle("選んだ 2 ファイルを比較")
            .setIcon("git-compare")
            .onClick(() => {
              const series = this.series(a).series;
              const x = series.find((v) => v.name === a.name),
                y = series.find((v) => v.name === b.name);
              const swap = a.parent === b.parent && x && y && x.key > y.key;
              run(() => this.open(swap ? a : b, swap ? b : a));
            }),
        );
      }),
    );
    const refresh = () => {
      if (!this.sessions.size) return;
      this.refreshSessions();
      for (const view of this.views) view.refresh();
      w.requestSaveLayout();
    };
    this.registerEvent(v.on("create", refresh));
    this.registerEvent(v.on("delete", refresh));
    this.registerEvent(v.on("rename", refresh));
    this.registerEvent(
      v.on("modify", (file) => {
        if (!(file instanceof TFile)) return;
        const s = this.sessions.get(file);
        if (s && !s.following) run(() => s.external());
        for (const view of this.views)
          if (view.base === file) run(() => view.reloadBase(true));
      }),
    );
    const modes = () => {
      for (const [file, s] of this.sessions) run(() => this.syncMode(file, s));
    };
    this.registerEvent(w.on("layout-change", modes));
    this.registerEvent(w.on("file-open", modes));
    w.onLayoutReady(modes);
    this.registerEvent(
      w.on("editor-change", (editor, info) => {
        if (!info.file) return;
        const f = info.file,
          s = this.sessions.get(f);
        if (!s || !this.markdown(f).some((m) => m.editor === editor)) return;
        const value = editor.getValue();
        this.following.set(f, value);
        if (s.following) s.follow(value);
        else run(() => this.syncMode(f, s));
      }),
    );
    this.registerEvent(
      w.on("quit", (tasks) => {
        this.closing = true;
        tasks.add(() => this.finish());
      }),
    );
  }
  onunload() {
    this.closing = true;
    void this.finish();
  }
  private async finish() {
    await Promise.all(
      [...this.sessions.values()].map((s) => {
        if (s.composing) s.composition(false);
        return s.flush();
      }),
    );
  }
  private refreshSessions() {
    for (const [file, s] of this.sessions) {
      s.refresh();
      if (!s.following && !s.waiting && this.markdown(file).length)
        run(() => this.syncMode(file, s));
    }
  }
  async update() {
    this.resolver = new VersionResolver(this.options);
    this.refreshSessions();
    for (const view of this.views) {
      view.configure();
      view.refresh();
    }
    await this.saveData(this.options);
  }
  files(f: TFile) {
    return (
      f.parent?.children.filter(
        (p): p is TFile => p instanceof TFile && p.extension === "md",
      ) ?? []
    );
  }
  series(f: TFile) {
    return this.resolver.resolve(
      f.name,
      this.files(f).map((p) => p.name),
    );
  }
  markdown(file: TFile) {
    return this.app.workspace
      .getLeavesOfType("markdown")
      .map((l) => l.view)
      .filter(
        (m): m is MarkdownView => m instanceof MarkdownView && m.file === file,
      );
  }
  async syncMode(file: TFile, s: EditSession) {
    if (this.closing || s.switching || s.composing) return;
    const read = () => this.markdown(file)[0]?.editor.getValue();
    const value = read();
    if (value !== undefined) {
      if (!s.following) {
        this.following.set(file, value);
        await s.enterFollow(read);
        if (!s.following) {
          s.refresh();
          for (const view of this.views) if (view.file === file) view.refresh();
        } else if (read() === undefined) await this.syncMode(file, s);
      }
    } else if (s.following) {
      await s.leaveFollow(
        async () => {
          // A closed MarkdownView may still have a pending Obsidian save.
          for (let n = 0; s.io.present() && !this.markdown(file).length; n++) {
            const raw = await s.io.read();
            if (
              editorText(raw) === editorText(this.following.get(file) ?? s.text)
            )
              break;
            if (n >= 20) {
              // Retain the last observed editor buffer if Obsidian has not saved it.
              new Notice(
                "通常エディタの保存を確認できません。外部の内容と見比べてください",
              );
              return false as const;
            }
            await new Promise((resolve) => setTimeout(resolve, 75));
          }
        },
        () => s.following && !this.markdown(file).length,
      );
      if (!s.following) this.following.delete(file);
      else if (read() !== undefined) s.follow(read()!);
    } else s.refresh();
  }
  async closeEditors(file: TFile) {
    const views = this.markdown(file);
    await Promise.all(views.map((m) => m.save()));
    for (const m of views) if (m.file === file) m.leaf.detach();
    const s = this.sessions.get(file);
    if (s) await this.syncMode(file, s);
  }
  // vault.read strips the UTF-8 BOM, but vault.process supplies it to the callback.
  private async readRaw(file: TFile) {
    return new TextDecoder("utf-8", { ignoreBOM: true, fatal: true }).decode(
      await this.app.vault.readBinary(file),
    );
  }
  private storage(file: TFile): Storage {
    const { vault: v, fileManager } = this.app;
    const backups = new Map<string, TFile>();
    return {
      path: () => file.path,
      exists: (p) => !!v.getAbstractFileByPath(p),
      present: () => v.getFileByPath(file.path) === file,
      latest: () => file.extension === "md" && this.series(file).editable,
      delay: () => this.options.saveDelay,
      read: () => this.readRaw(file),
      process: (fn) => v.process(file, fn),
      create: async (p, raw) => {
        if (v.getAbstractFileByPath(p) || (await v.adapter.exists(p)))
          throw Error("同名のファイルがあります");
        const created = await v.create(p, raw);
        if (created.name.startsWith("【退避】")) backups.set(p, created);
      },
      updateBackup: async (f, raw) => {
        const backup = backups.get(f.path);
        if (!backup || v.getFileByPath(f.path) !== backup)
          throw Error("退避先が変わりました");
        await v.process(backup, (current) => {
          if (current !== f.raw) throw Error("退避ファイルが変更されました");
          return raw;
        });
      },
      trash: async (f) => {
        const backup = backups.get(f.path);
        if (
          backup &&
          v.getFileByPath(f.path) === backup &&
          (await this.readRaw(backup)) === f.raw
        )
          await fileManager.trashFile(backup);
        backups.delete(f.path);
      },
    };
  }
  async acquire(file: TFile) {
    const found = this.sessions.get(file) ?? this.opening.get(file);
    if (found) return found;
    const loading = (async () => {
      const io = this.storage(file);
      const s = new EditSession(io, await io.read());
      this.sessions.set(file, s);
      await this.syncMode(file, s);
      return s;
    })();
    this.opening.set(file, loading);
    try {
      return await loading;
    } finally {
      this.opening.delete(file);
    }
  }
  release(file: TFile, s: EditSession) {
    if (s.listeners.size || s.dirty || this.sessions.get(file) !== s) return;
    this.sessions.delete(file);
    this.following.delete(file);
  }
  chooseBase(file: TFile, pick?: (f: TFile) => unknown) {
    choose(
      this.app,
      this.app.vault.getMarkdownFiles().filter((f) => f !== file),
      "比較するファイルを選ぶ",
      pick ?? ((base) => this.open(file, base)),
    );
  }
  async previous(file: TFile) {
    const { previous } = this.series(file);
    const files = this.files(file).filter((f) =>
      previous.some((v) => v.name === f.name),
    );
    if (files.length === 1) return this.open(file, files[0]);
    if (files.length)
      return choose(this.app, files, "ひとつ前の版を選択", (base) =>
        this.open(file, base),
      );
    if (
      await ask(this.app, "同じフォルダに前の版が見つかりません", [
        "比較するファイルを選ぶ",
      ])
    )
      this.chooseBase(file);
  }
  async open(file: TFile, base: TFile, leaf?: WorkspaceLeaf) {
    if (file === base) throw Error("同じファイルは選択できません");
    const w = this.app.workspace,
      target = leaf ?? w.getLeaf("tab");
    await target.setViewState({
      type: TYPE,
      active: true,
      state: { right: file.path, left: base.path },
    });
    await w.revealLeaf(target);
  }
  async next(file: TFile, view?: DiffView | null) {
    const v = this.app.vault,
      s = this.sessions.get(file);
    const { editable, latest } = this.series(file);
    if (!editable) {
      const current = v.getFileByPath(sibling(file, latest[0].name));
      if (
        current &&
        (await ask(
          this.app,
          "最新版（" + current.name + "）から作成してください",
          ["最新版で開く"],
        ))
      )
        await this.previous(current);
      return;
    }
    const check = () => {
      if (
        v.getFileByPath(file.path) !== file ||
        (s && (s.status !== "normal" || s.composing || s.switching))
      )
        throw Error("保存状態を確認してください");
      return this.resolver.next(
        file.name,
        this.files(file).map((f) => f.name),
      );
    };
    check();
    const editors = this.markdown(file);
    if (s?.dirty) await s.flush();
    for (const m of editors) await m.save();
    const raw = await this.readRaw(file);
    const { name, keepRight } = check(),
      path = sibling(file, name);
    if (await v.adapter.exists(path))
      throw Error("同じ名前のファイルがすでにあります");
    if (
      s?.dirty ||
      check().name !== name ||
      sibling(file, name) !== path ||
      this.markdown(file).some(
        (m) => editorText(m.editor.getValue()) !== editorText(raw),
      )
    )
      throw Error("内容が変わりました。保存後に再実行してください");
    const created = await v.create(path, raw);
    if (keepRight && view?.file === file) await view.selectBase(created);
    else
      await this.open(keepRight ? file : created, keepRight ? created : file);
  }
}
