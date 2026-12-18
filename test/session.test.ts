import { test } from "node:test";
import assert from "node:assert/strict";
import { EditorState } from "@codemirror/state";
import { EditSession, type Storage } from "../src/session";
// The session uses window timers, as Obsidian requires for popout windows.
(globalThis as { window?: unknown }).window ??= globalThis;
function setup(raw = "本文") {
  const state = {
    raw,
    exists: true,
    latest: true,
    writes: 0,
    fail: false,
    noCopy: false,
    path: "本/章 ver002.md",
    before: () => {},
    after: () => {},
  };
  const copies = new Map<string, string>();
  const io: Storage = {
    path: () => state.path,
    present: () => state.exists,
    exists: (p) =>
      copies.has(p) || (!p.includes("(2)") && p.includes("【退避】")),
    latest: () => state.latest,
    delay: () => 100,
    read: async () => state.raw,
    process: async (fn) => {
      state.before();
      if (state.fail) throw Error("locked");
      state.raw = fn(state.raw);
      state.writes++;
      state.after();
      return state.raw;
    },
    create: async (p, r) => {
      if (state.noCopy) throw Error();
      copies.set(p, r);
    },
    updateBackup: async (f, r) => {
      copies.set(f.path, r);
    },
    trash: async (f) => {
      copies.delete(f.path);
    },
  };
  const s = new EditSession(io, raw);
  const edit = (x: string, source?: unknown) =>
    s.edit(
      EditorState.create({ doc: s.text }).update({
        changes: { from: s.text.length, insert: x },
      }),
      source,
    );
  return { s, state, copies, edit };
}
test("IME の所有ビューだけが編集でき、他のビューは変換を解除できない", async () => {
  const { s, edit, state } = setup();
  const first = {},
    second = {};
  assert.ok(s.composition(true, first));
  assert.ok(s.canEdit(first));
  assert.ok(!s.canEdit(second));
  assert.equal(s.composition(true, second), false);
  assert.equal(s.composition(false, second), false);
  edit("変換中", first);
  edit("割り込み", second);
  await s.flush();
  assert.equal(state.writes, 0);
  assert.equal(s.text, "本文変換中");
  assert.ok(s.composition(false, first));
  edit("確定", second);
  await s.flush();
  assert.equal(state.raw, "本文変換中確定");
});
test("保存後に通常エディタが旧内容を返しても差分ビューを巻き戻さない", async () => {
  const { s, edit, state } = setup();
  edit("追記");
  const seen: string[] = [];
  s.listeners.add(() => seen.push(s.text));
  await s.enterFollow(() => "本文");
  assert.ok(s.following);
  assert.ok(seen.every((value) => value === "本文追記"));
  assert.equal(state.raw, s.text);
  await s.leaveFollow(
    async () => {},
    () => true,
  );
  assert.equal(s.status, "normal");
  assert.ok(s.editable);
});
test("閉じる確認中に開いた別ビューの原稿と退避を保護する", async () => {
  const { s, edit, state, copies } = setup();
  edit("一");
  state.raw = "外部";
  await s.flush();
  const version = s.version;
  const listener = () => {};
  s.listeners.add(listener);
  await assert.rejects(s.resolve(undefined, version, true));
  edit("二");
  s.listeners.delete(listener);
  await assert.rejects(s.resolve(undefined, version, true));
  await assert.rejects(s.resolve("別名.md", version));
  await s.flush();
  assert.equal(s.text, "本文一二");
  assert.ok(s.waiting);
  assert.deepEqual([...copies.values()], ["本文一二"]);
});
test("保存中の入力・BOM・CRLF・末尾改行・Undo", async () => {
  const { s, state, edit } = setup("\uFEFF---\r\nkey: v\r\n---\r\n本文");
  edit("１");
  state.after = () => edit("\n");
  await s.save();
  assert.ok(s.dirty);
  assert.equal(state.raw, "\uFEFF---\r\nkey: v\r\n---\r\n本文１");
  state.after = () => {};
  await s.flush();
  assert.equal(state.raw, "\uFEFF---\r\nkey: v\r\n---\r\n本文１\r\n");
  assert.ok(s.history(true));
  assert.ok(s.history(false));
  await s.flush();
});
test("競合・再確認・旧版化・退避の更新と片付け", async () => {
  const { s, state, copies, edit } = setup();
  edit("1");
  state.raw = "外部";
  await s.flush();
  assert.equal(s.status, "conflict");
  assert.equal(state.writes, 0);
  assert.match([...copies.keys()][0], / \(2\).md$/);
  edit("2");
  await s.flush();
  assert.deepEqual([...copies.values()], ["本文12"]);
  state.latest = false;
  s.refresh();
  await s.save("overwrite", "外部");
  assert.equal(s.status, "old");
  assert.equal(state.writes, 0);
  state.latest = true;
  s.refresh();
  assert.equal(s.status, "conflict");
  state.raw = "再変更";
  await s.save("overwrite", "外部");
  assert.equal(state.writes, 0);
  await s.save("overwrite", "再変更");
  assert.equal(state.raw, "本文12");
  assert.equal(copies.size, 0);
});
test("保存失敗、削除、別名保存", async () => {
  const { s, state, copies, edit } = setup();
  edit("1");
  state.fail = true;
  state.noCopy = true;
  await s.flush();
  assert.equal(s.status, "failed");
  assert.ok(s.backupFailed);
  state.latest = false;
  s.refresh();
  assert.equal(s.status, "old");
  state.latest = true;
  s.refresh();
  state.fail = false;
  state.noCopy = false;
  await s.save("retry");
  assert.equal(state.raw, "本文1");
  edit("2");
  state.exists = false;
  s.refresh();
  await s.idle();
  assert.equal(s.status, "deleted");
  assert.ok(!s.editable);
  await s.resolve("copy.md");
  assert.deepEqual([...copies.values()], ["本文12"]);
});
test("処理中の旧版化と削除", async () => {
  const { s, state, edit } = setup();
  edit("1");
  state.before = () => (state.latest = false);
  await s.flush();
  assert.equal(state.writes, 0);
  assert.equal(s.status, "old");
  state.latest = true;
  s.refresh();
  state.before = () => {};
  state.after = () => (state.exists = false);
  await s.flush();
  assert.equal(s.status, "deleted");
  assert.equal(s.text, "本文1");
});
test("IME中の外部変更と追従", async () => {
  const { s, state, edit } = setup();
  s.composition(true);
  state.raw = "外部";
  await s.external();
  assert.equal(s.text, "本文");
  edit("変更");
  s.composition(false);
  await s.idle();
  assert.equal(s.status, "conflict");
  await s.enterFollow(() => "無視");
  assert.equal(s.following, false);
  await s.resolve();
  assert.equal(s.text, "外部");
  edit("A");
  await s.enterFollow(() => "通常エディタ");
  assert.equal(state.raw, "外部A");
  assert.ok(!s.editable);
  state.raw = "別";
  await s.external();
  await s.flush();
  assert.equal(s.text, "通常エディタ");
  assert.equal(state.writes, 1);
  await s.leaveFollow(
    async () => {
      state.raw = "保存済";
    },
    () => true,
  );
  assert.ok(s.editable);
  assert.equal(s.text, "保存済");
});

test("通常エディタ終了時に保存結果が違う場合は保護する", async () => {
  const { s, state, copies } = setup();
  s.follow("保存を待っている原稿");
  await s.leaveFollow(
    async () => false,
    () => true,
  );
  await s.idle();
  assert.equal(s.status, "conflict");
  assert.deepEqual([...copies.values()], ["保存を待っている原稿"]);
  assert.equal(state.writes, 0);
});
test("保存直前の競合、退避後の別名保存、外部変更の反映", async () => {
  const { s, state, edit, copies } = setup();
  edit("追記");
  state.before = () => {
    state.raw = "更新";
  };
  await s.flush();
  assert.equal(s.status, "conflict");
  assert.equal(state.raw, "更新");
  assert.equal(state.writes, 0);
  await s.resolve("別名.md");
  assert.equal(s.text, "更新");
  assert.equal(copies.get("別名.md"), "本文追記");
  state.raw = "本文変更";
  await s.external();
  assert.equal(s.text, "本文変更");
});
