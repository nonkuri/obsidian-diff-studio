import {
  MarkdownView,
  Notice,
  Plugin,
  TFile,
  type TAbstractFile,
  normalizePath,
  type WorkspaceLeaf,
} from "obsidian";
import { EditSession, type Storage } from "./session";
import { loadOptions, editorText, type Options } from "./options";
import { VersionResolver } from "./versions";
import { DiffView, TYPE } from "./view";
import { rememberScroll, sourceEditor } from "./scroll";
import { StudioSettings } from "./settings";
import { ask, choose, run } from "./dialogs";

export const sibling = (file: TFile, name: string) =>
  normalizePath((file.parent?.path ?? "") + "/" + name);
export default class Studio extends Plugin {
  options = loadOptions();
  resolver = new VersionResolver(this.options);
  sessions = new Map<TFile, EditSession>();
  views = new Set<DiffView>();
  private opening = new Map<TFile, Promise<EditSession>>();
  closing = false;
  async onload() {
    this.options = loadOptions(
      (await this.loadData()) as Partial<Options> | null,
    );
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
              const swap =
                a.parent === b.parent && this.series(a).isOlder(b.name);
              run(() => this.open(swap ? a : b, swap ? b : a));
            }),
        );
      }),
    );
    const refresh = (entry: TAbstractFile, oldPath?: string) => {
      if (!this.sessions.size) return;
      const folders = new Set<string>();
      if (entry instanceof TFile) {
        for (const path of [entry.path, oldPath]) {
          if (!path) continue;
          const slash = path.lastIndexOf("/");
          if (
            /\.md$/i.test(path) &&
            !path.slice(slash + 1).startsWith("【退避】")
          )
            folders.add(path.slice(0, slash + 1));
        }
      }
      const direct = (file?: TFile) =>
        !!file &&
        (file === entry ||
          file.path === entry.path ||
          (!(entry instanceof TFile) &&
            file.path.startsWith(entry.path + "/")));
      const affected = (file: TFile) =>
        direct(file) ||
        folders.has(file.path.slice(0, file.path.lastIndexOf("/") + 1));
      this.refreshSessions(affected);
      let renamed = false;
      for (const view of this.views) {
        if (!view.file || (!affected(view.file) && !direct(view.base)))
          continue;
        view.refresh();
        if (oldPath && (direct(view.file) || direct(view.base))) {
          renamed = true;
          if (direct(view.file)) view.updateTitle();
        }
      }
      if (renamed) w.requestSaveLayout();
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
      // The visible editor can change while the session stays in follow mode.
      for (const view of this.views) view.syncScroll();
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
  private refreshSessions(affected?: (file: TFile) => boolean) {
    for (const [file, s] of this.sessions) {
      if (affected && !affected(file)) continue;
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
  scrollSource(file: TFile) {
    const editors = this.markdown(file).map(sourceEditor);
    return (
      editors.find((v) => v?.scrollDOM.clientHeight) ?? editors.find((v) => v)
    );
  }
  async syncMode(file: TFile, s: EditSession) {
    if (this.closing || s.switching || s.composing) return;
    const read = () => this.markdown(file)[0]?.editor.getValue();
    const value = read();
    if (value !== undefined) {
      if (!s.following) {
        await s.enterFollow(read);
        if (!s.following) {
          s.refresh();
          for (const view of this.views) if (view.file === file) view.refresh();
        } else if (read() === undefined) await this.syncMode(file, s);
      } else if (
        value &&
        !s.text &&
        this.markdown(file).length === 1 &&
        editorText(value) === editorText(s.disk)
      ) {
        // A split can announce its layout before the MarkdownView loads.
        // Loading the saved draft need not fire an editor-change event.
        s.follow(value);
      }
    } else if (s.following) {
      await s.leaveFollow(
        async () => {
          // A closed MarkdownView may still have a pending Obsidian save.
          for (let n = 0; s.io.present() && !this.markdown(file).length; n++) {
            const raw = await s.io.read();
            if (editorText(raw) === s.text) break;
            if (n >= 20) {
              // Retain the last observed editor buffer if Obsidian has not saved it.
              return false as const;
            }
            await new Promise((resolve) => window.setTimeout(resolve, 75));
          }
        },
        () => s.following && !this.markdown(file).length,
      );
      if (s.following) {
        const reopened = read();
        if (reopened !== undefined) s.follow(reopened);
      } else if (s.conflict !== null) {
        new Notice(
          "通常エディタの保存を確認できません。外部の内容と見比べてください",
        );
      }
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
    rememberScroll(this.scrollSource(file));
    const w = this.app.workspace,
      target = leaf ?? w.getLeaf("tab");
    await target.setViewState({
      type: TYPE,
      active: true,
      state: { right: file.path, left: base.path },
    });
    await w.revealLeaf(target);
  }
  async openLatest(file: TFile, open: (file: TFile) => Promise<void>) {
    const latest = this.series(file)
      .latest.map((v) => this.app.vault.getFileByPath(sibling(file, v.name)))
      .filter((f): f is TFile => !!f);
    if (latest.length === 1) return open(latest[0]);
    if (latest.length) choose(this.app, latest, "最新版を選択", open);
  }
  async next(file: TFile, view?: DiffView | null) {
    const v = this.app.vault,
      s = this.sessions.get(file);
    const { editable, latest } = this.series(file);
    if (!editable) {
      if (
        await ask(
          this.app,
          "最新版（" +
            latest.map((v) => v.name).join("、") +
            "）から作成してください",
          ["最新版で開く"],
        )
      )
        await this.openLatest(file, (f) => this.previous(f));
      return;
    }
    const now = new Date();
    const check = () => {
      if (
        v.getFileByPath(file.path) !== file ||
        (s && (s.status !== "normal" || s.composing || s.switching))
      )
        throw Error("保存状態を確認してください");
      return this.resolver.next(
        file.name,
        this.files(file).map((f) => f.name),
        now,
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
    if (keepRight) {
      const existing =
        view?.file === file && this.views.has(view)
          ? view
          : [...this.views].find((v) => v.file === file);
      if (existing) {
        await existing.selectBase(created);
        await this.app.workspace.revealLeaf(existing.leaf);
        return;
      }
    }
    await this.open(keepRight ? file : created, keepRight ? created : file);
  }
}
