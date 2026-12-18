import {
  EditorState,
  Transaction,
  type ChangeSet,
  type EditorSelection,
} from "@codemirror/state";
import { history, undo, redo } from "@codemirror/commands";
import { diffChars } from "diff";
import { editorText, serialize } from "./options";
import { stamp } from "./versions";

export type Status = "deleted" | "old" | "conflict" | "failed" | "normal";
export type Backup = { path: string; raw: string };
export interface Storage {
  path(): string;
  exists(path: string): boolean;
  present(): boolean;
  latest(): boolean;
  delay(): number;
  read(): Promise<string>;
  process(fn: (raw: string) => string): Promise<string>;
  create(path: string, raw: string): Promise<void>;
  updateBackup(file: Backup, raw: string): Promise<void>;
  trash(file: Backup): Promise<void>;
}
export function patchText(before: string, after: string) {
  const changes: { from: number; to: number; insert: string }[] = [];
  const parts = diffChars(before, after, { timeout: 12, maxEditLength: 1500 });
  if (!parts) {
    let start = 0,
      end = 0;
    while (
      start < Math.min(before.length, after.length) &&
      before[start] === after[start]
    )
      start++;
    while (
      end < Math.min(before.length, after.length) - start &&
      before.at(-1 - end) === after.at(-1 - end)
    )
      end++;
    return [
      {
        from: start,
        to: before.length - end,
        insert: after.slice(start, after.length - end),
      },
    ];
  }
  let at = 0;
  for (const p of parts) {
    if (p.added) changes.push({ from: at, to: at, insert: p.value });
    else {
      if (p.removed)
        changes.push({ from: at, to: at + p.value.length, insert: "" });
      at += p.value.length;
    }
  }
  return changes;
}
class Aborted extends Error {}
const aborted = new Aborted("aborted");
export class EditSession {
  private document: EditorState;
  private timer?: number;
  private queue = Promise.resolve();
  private deferred = false;
  private pending = false;
  private backup?: Backup;
  private previous: Status = "normal";
  private revision = 0;
  private stale = false;
  private missing = false;
  private compositionOwner?: unknown;
  get composing() {
    return this.compositionOwner !== undefined;
  }
  get version() {
    return this.revision;
  }
  following = false;
  switching = false;
  dirty = false;
  conflict: string | null = null;
  failure = "";
  backupFailed = false;
  listeners = new Set<
    (changes?: ChangeSet, source?: unknown, selection?: EditorSelection) => void
  >();
  constructor(
    readonly io: Storage,
    public disk: string,
  ) {
    this.document = EditorState.create({
      doc: editorText(disk),
      extensions: history(),
    });
    this.refresh();
  }
  get text() {
    return this.document.doc.toString();
  }
  get raw() {
    return serialize(this.text, this.disk);
  }
  get status(): Status {
    return this.missing
      ? "deleted"
      : this.stale
        ? "old"
        : this.conflict !== null
          ? "conflict"
          : this.failure
            ? "failed"
            : "normal";
  }
  get editable() {
    return !this.following && !this.switching && !this.missing && !this.stale;
  }
  canEdit(source: unknown = this) {
    return (
      this.editable && (!this.composing || source === this.compositionOwner)
    );
  }
  get waiting() {
    return this.dirty && this.status !== "normal";
  }
  private emit(
    changes?: ChangeSet,
    source?: unknown,
    selection?: EditorSelection,
  ) {
    for (const fn of this.listeners) fn(changes, source, selection);
  }
  private enqueue(job: () => Promise<void>) {
    const promise = this.queue.then(job);
    this.queue = promise.catch(() => {});
    return promise;
  }
  async idle() {
    let q;
    do {
      q = this.queue;
      await q;
    } while (q !== this.queue);
  }
  refresh() {
    this.missing = !this.io.present();
    this.stale = !this.missing && !this.io.latest();
    const changed = this.previous !== this.status;
    this.previous = this.status;
    if (changed && this.dirty) {
      window.clearTimeout(this.timer);
      if (this.waiting) void this.protect();
      else this.schedule();
    }
    this.emit();
  }
  private schedule() {
    window.clearTimeout(this.timer);
    if (!this.dirty || this.composing || this.following) return;
    this.timer = window.setTimeout(() => void this.flush(), this.io.delay());
  }
  private accept(tr: Transaction, source?: unknown) {
    this.document = tr.state;
    this.revision++;
    this.dirty = true;
    this.schedule();
    this.emit(tr.changes, source, tr.state.selection);
  }
  edit(tr: Transaction, source?: unknown) {
    if (!this.canEdit(source) || !tr.docChanged) return;
    const select = this.document.update({
      selection: tr.startState.selection,
      annotations: Transaction.addToHistory.of(false),
    });
    this.accept(
      select.state.update({
        changes: tr.changes,
        selection: tr.newSelection,
        userEvent: tr.annotation(Transaction.userEvent),
      }),
      source,
    );
  }
  history(back: boolean) {
    if (!this.editable || this.composing) return false;
    return (back ? undo : redo)({
      state: this.document,
      dispatch: (tr) => this.accept(tr),
    });
  }
  private setText(text: string) {
    if (this.text === text) return;
    const tr = this.document.update({
      changes: patchText(this.text, text),
      annotations: Transaction.addToHistory.of(false),
    });
    this.document = tr.state;
    this.revision++;
    this.emit(tr.changes);
  }
  composition(active: boolean, source?: unknown) {
    if (active) {
      if (!this.canEdit(source)) return false;
      this.compositionOwner = source ?? this;
      window.clearTimeout(this.timer);
      this.emit();
      return true;
    }
    if (
      !this.composing ||
      (source !== undefined && source !== this.compositionOwner)
    )
      return false;
    this.compositionOwner = undefined;
    if (this.deferred) {
      this.deferred = false;
      void this.external();
    }
    this.schedule();
    this.emit();
    return true;
  }
  external() {
    return this.enqueue(async () => {
      if (this.following || !this.io.present()) return;
      if (this.composing) {
        this.deferred = true;
        return;
      }
      const raw = await this.io.read();
      if (this.composing) {
        this.deferred = true;
        return;
      }
      if (!this.io.present() || this.following) return;
      if (this.dirty) {
        this.conflict = raw === this.disk ? null : raw;
      } else if (raw !== this.disk) {
        this.disk = raw;
        this.setText(editorText(raw));
      }
      this.refresh();
    });
  }
  save(mode: "normal" | "retry" | "overwrite" = "normal", expected?: string) {
    return this.enqueue(async () => {
      const required =
        mode === "retry"
          ? "failed"
          : mode === "overwrite"
            ? "conflict"
            : "normal";
      const allowed = () =>
        this.status === required &&
        !this.following &&
        !this.composing &&
        this.dirty &&
        (mode !== "overwrite" || this.conflict === expected);
      this.refresh();
      if (!allowed()) return;
      const raw = this.raw,
        version = this.revision,
        path = this.io.path();
      const known = mode === "overwrite" ? expected : this.disk;
      try {
        const saved = await this.io.process((current) => {
          if (
            !allowed() ||
            !this.io.present() ||
            !this.io.latest() ||
            this.io.path() !== path
          )
            throw aborted;
          if (current !== known) {
            this.conflict = current;
            throw aborted;
          }
          return raw;
        });
        if (saved !== raw) throw Error("保存結果を確認できません");
        this.disk = raw;
        this.dirty = this.revision !== version;
        this.conflict = null;
        this.failure = "";
        if (!this.dirty) await this.cleanup();
        else this.schedule();
      } catch (e) {
        if (e !== aborted) this.failure = String(e);
      }
      this.refresh();
    });
  }
  async flush() {
    window.clearTimeout(this.timer);
    await this.save();
    if (this.waiting) await this.protect();
    await this.idle();
  }
  private protect() {
    if (this.pending) return this.queue;
    this.pending = true;
    return this.enqueue(async () => {
      this.pending = false;
      if (!this.waiting) return;
      const raw = this.raw;
      try {
        if (!this.backup) {
          const path = this.io.path(),
            pos = path.lastIndexOf("/") + 1;
          const stem =
            path.slice(0, pos) +
            "【退避】" +
            path.slice(pos, -3) +
            " " +
            stamp(new Date());
          let name = stem + ".md",
            i = 2;
          while (this.io.exists(name)) {
            name = stem + " (" + i + ").md";
            i++;
          }
          await this.io.create(name, raw);
          this.backup = { path: name, raw };
        } else if (this.backup.raw !== raw) {
          await this.io.updateBackup(this.backup, raw);
          this.backup.raw = raw;
        }
        this.backupFailed = false;
      } catch {
        this.backupFailed = true;
      }
      this.emit();
    });
  }
  private async cleanup() {
    if (this.backup) {
      try {
        await this.io.trash(this.backup);
      } catch {
        /* Leave a modified recovery file untouched. */
      }
      this.backup = undefined;
    }
    this.backupFailed = false;
  }
  resolve(copyPath?: string, version = this.revision, closing = false) {
    const stale = () =>
      this.revision !== version ||
      this.composing ||
      (closing && this.listeners.size > 0);
    return this.enqueue(async () => {
      if (stale())
        throw Error("編集内容が変わりました。もう一度操作してください");
      if (copyPath) {
        if (this.io.exists(copyPath)) throw Error("同名のファイルがあります");
        await this.io.create(copyPath, this.raw);
      }
      const raw = this.io.present() ? await this.io.read() : null;
      if (stale()) throw Error("新しい編集内容を保持しています");
      if (raw !== null) {
        this.disk = raw;
        this.setText(editorText(raw));
      }
      this.dirty = false;
      this.failure = "";
      this.conflict = null;
      window.clearTimeout(this.timer);
      await this.cleanup();
      this.refresh();
    });
  }
  follow(text: string) {
    if (this.dirty || this.composing) return false;
    this.following = true;
    this.setText(editorText(text));
    this.emit();
    return true;
  }
  async enterFollow(read: () => string | undefined) {
    if (this.switching || this.composing || this.waiting) return;
    this.switching = true;
    this.emit();
    try {
      const before = this.dirty ? editorText(this.disk) : undefined;
      if (this.dirty) await this.flush();
      const text = read();
      if (text !== undefined && !this.dirty) {
        // MarkdownView may still expose the pre-save disk snapshot. Keep the
        // just-saved text until its editor-change event catches up.
        this.follow(editorText(text) === before ? this.disk : text);
      }
    } finally {
      this.switching = false;
      this.emit();
    }
  }
  async leaveFollow(wait: () => Promise<void | false>, closed: () => boolean) {
    if (!this.following || this.switching) return;
    this.switching = true;
    try {
      const saved = await wait();
      if (!this.io.present()) {
        this.following = false;
        this.refresh();
        return;
      }
      const raw = await this.io.read();
      if (!closed()) return;
      if (saved === false && editorText(raw) !== this.text) {
        this.following = false;
        this.conflict = raw;
        this.dirty = true;
        void this.protect();
        return;
      }
      this.disk = raw;
      this.setText(editorText(raw));
      this.following = false;
    } finally {
      this.switching = false;
      this.refresh();
    }
  }
}
