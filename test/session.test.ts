import { test } from "node:test";
import assert from "node:assert/strict";
import { EditorState } from "@codemirror/state";
import { EditSession, type Storage } from "../src/session";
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
  const edit = (x: string) =>
    s.edit(
      EditorState.create({ doc: s.text }).update({
        changes: { from: s.text.length, insert: x },
      }),
    );
  return { s, state, copies, edit };
}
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
