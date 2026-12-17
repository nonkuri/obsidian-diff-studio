// Integration test in a disposable vault and a separate Electron profile.
import { chromium } from "@playwright/test";
import { spawn } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  copyFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
const exe =
  process.env.OBSIDIAN_EXE ??
  join(
    process.env.USERPROFILE,
    "AppData",
    "Local",
    "Programs",
    "Obsidian",
    "Obsidian.exe",
  );
const root = mkdtempSync(join(tmpdir(), "diff-studio-"));
const profile = join(root, "obsidian"),
  vault = join(root, "Test"),
  settings = join(vault, ".obsidian"),
  dest = join(settings, "plugins", "diff-studio");
mkdirSync(dest, { recursive: true });
mkdirSync(profile);
const json = (path, obj) => writeFileSync(path, JSON.stringify(obj));
json(join(profile, "obsidian.json"), {
  vaults: { 1122334455667788: { path: vault, ts: Date.now(), open: true } },
  disableUpdate: true,
});
json(join(settings, "community-plugins.json"), ["diff-studio"]);
json(join(settings, "app.json"), { safeMode: false });
for (const file of ["main.js", "manifest.json", "styles.css"])
  copyFileSync(file, join(dest, file));
const a = "章 ver001.md",
  b = "章 ver002.md";
writeFileSync(join(vault, a), "私は昨日学校へ行った。\n分かっている。");
writeFileSync(join(vault, b), "僕は今日、学校に行った。\nわかっている。");
const proc = spawn(
  exe,
  [
    "--user-data-dir=" + profile,
    "--remote-debugging-port=0",
    "--disable-background-networking",
    "--disable-updates",
  ],
  {
    env: { ...process.env, APPDATA: root, LOCALAPPDATA: root },
    windowsHide: true,
    stdio: "ignore",
  },
);
let browser;
try {
  let port;
  for (let i = 0; i < 120 && !port; i++) {
    await delay(100);
    try {
      port = readFileSync(join(profile, "DevToolsActivePort"), "utf8").split(
        /\s/,
      )[0];
    } catch {}
  }
  if (!port)
    throw Error("No test profile debugging port, exit " + proc.exitCode);
  browser = await chromium.connectOverCDP("http://127.0.0.1:" + port);
  let page;
  for (let i = 0; i < 80 && !page; i++) {
    for (const p of browser.contexts()[0].pages()) {
      if (
        await p
          .evaluate(
            (path) => window.app?.vault?.adapter?.getBasePath() === path,
            vault,
          )
          .catch(() => false)
      )
        page = p;
    }
    if (!page) await delay(150);
  }
  if (!page) throw Error("Isolated vault did not load");
  await page.setViewportSize({ width: 1500, height: 920 });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on("pageerror", (e) => {
    errors.push(String(e));
    console.error(e);
  });
  page.on("console", (m) => {
    if (m.type() === "error") console.error(m.text());
  });
  await page.waitForFunction(() => app.workspace.layoutReady);
  const enable = page.getByRole("button", {
    name: /作成者を信頼しプラグインを有効化|Trust author and enable plugins/i,
  });
  if (await enable.isVisible()) await enable.click();
  await page.waitForFunction(() => !!app.plugins.plugins["diff-studio"]);
  await page.evaluate(async (file) => {
    window.studio = app.plugins.plugins["diff-studio"];
    if (!studio) throw Error("Plugin failed to load");
    await studio.previous(app.vault.getFileByPath(file));
    window.current = () => app.workspace.getLeavesOfType("diff-studio")[0].view;
  }, b);
  await page.waitForSelector(".ds-right .ds-change");
  console.log(await page.locator(".ds-header").innerText());
  assert.deepEqual(
    await page.locator(".ds-left .ds-change").allTextContents(),
    ["私", "昨日", "へ", "分か"],
  );
  assert.ok(await page.evaluate(() => !!current().editor.worker));
  const checkLayout = async (swapped) => {
    const layout = await page.evaluate(() => {
      const view = current(),
        editor = view.editor;
      const [base, target] = view.contentEl.querySelectorAll(".ds-labels span");
      const x = (el) => el.getBoundingClientRect().left;
      return {
        swapped: x(editor.right.dom) < x(editor.left.dom),
        baseAligned: Math.abs(x(base) - x(editor.left.dom)) < 2,
        targetAligned: Math.abs(x(target) - x(editor.right.dom)) < 2,
        baseName: base.textContent.startsWith(view.base.name),
        targetName: target.textContent.startsWith(view.file.name),
      };
    });
    assert.deepEqual(layout, {
      swapped,
      baseAligned: true,
      targetAligned: true,
      baseName: true,
      targetName: true,
    });
  };
  await checkLayout(false);
  await page.locator('.ds-controls button[title="設定"]').click();
  // Obsidian may mount its modal in a separate frame.
  let toggle;
  for (let i = 0; i < 40 && !toggle; i++) {
    await delay(50);
    for (const tab of browser.contexts()[0].pages()) {
      for (const frame of tab.frames()) {
        const setting = frame
          .locator(".setting-item")
          .filter({ hasText: "左右を入れ替える" });
        if (await setting.count())
          toggle = setting.locator(".checkbox-container");
      }
    }
  }
  assert.ok(toggle, "swap setting missing");
  await toggle.click();
  await page.waitForFunction(
    async () => (await studio.loadData())?.swapSides === true,
  );
  await toggle.press("Escape");
  await checkLayout(true);
  console.log("Swapped panes, filename labels and persisted setting OK");
  assert.equal(
    await page.locator(".ds-left .cm-content").getAttribute("contenteditable"),
    "false",
  );
  await page.locator(".ds-right .cm-content").click();
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText("追加");
  await page.evaluate(() => current().session.flush());
  assert.ok(readFileSync(join(vault, b), "utf8").endsWith("追加"));
  assert.equal(
    readFileSync(join(vault, a), "utf8"),
    "私は昨日学校へ行った。\n分かっている。",
  );
  console.log("Obsidian edit OK");
  await page.evaluate(async () => {
    const v = current(),
      e = v.editor;
    e.left.dispatch({ changes: { from: 0, insert: "書き込み禁止" } });
    if (!e.left.state.doc.toString().startsWith("私は"))
      throw Error("left editor changed");
    await studio.open(v.file, v.base);
  });
  await page.waitForFunction(() => studio.views.size === 2);
  await page.evaluate(async () => {
    const [one, two] = [...studio.views];
    const e = two.editor.right;
    e.dispatch({ changes: { from: 0, insert: "共有" } });
    if (!one.editor.right.state.doc.toString().startsWith("共有"))
      throw Error("not synced");
    one.session.history(true);
    if (e.state.doc.toString().startsWith("共有")) throw Error("undo");
    await one.session.flush();
    two.leaf.detach();
    await app.workspace.revealLeaf(one.leaf);
  });
  await page.waitForFunction(() => studio.views.size === 1);
  await page.evaluate(async () => {
    const v = current(),
      e = v.editor.right;
    e.contentDOM.dispatchEvent(
      new CompositionEvent("compositionstart", { bubbles: true }),
    );
    e.dispatch({ changes: { from: 0, insert: "書きかけ" } });
    await app.vault.modify(v.file, "外部");
    await new Promise((resolve) => setTimeout(resolve, 350));
    if (
      v.session.status !== "normal" ||
      v.editor.applied === v.editor.generation
    )
      throw Error("ime");
    e.contentDOM.dispatchEvent(
      new CompositionEvent("compositionend", { bubbles: true }),
    );
  });
  await page.waitForFunction(() => current().session.status === "conflict");
  await page.waitForFunction(() =>
    app.vault.getMarkdownFiles().some((f) => f.name.startsWith("【退避】")),
  );
  assert.equal(readFileSync(join(vault, b), "utf8"), "外部");
  await page.evaluate(async () => {
    const v = current(),
      s = v.session;
    await s.save("overwrite", s.conflict);
    if (s.dirty) throw Error("overwrite");
    await app.vault.rename(v.file, "章 ver003.md");
    if (!v.getState().right.endsWith("003.md")) throw Error("rename");
    await studio.next(v.file, v);
  });
  await page.waitForFunction(() => studio.views.size === 2);
  assert.ok(
    readFileSync(join(vault, "章 ver004.md"), "utf8").startsWith("書きかけ"),
  );
  assert.ok(
    await page.evaluate(() => [...studio.views][0].editor.right.state.readOnly),
  );
  await page.evaluate(async () => {
    const v = [...studio.views][1];
    window.target = v;
    await app.workspace.getLeaf("tab").openFile(v.file);
  });
  await page.waitForFunction(() => target.session.following);
  await page.evaluate(async () => {
    const m = studio.markdown(target.file)[0];
    m.editor.setValue("通常側での未保存編集");
  });
  await page.waitForFunction(
    () => target.editor.right.state.doc.toString() === "通常側での未保存編集",
  );
  await page.evaluate(() => studio.closeEditors(target.file));
  await page.waitForFunction(() => target.session.editable);
  assert.equal(
    readFileSync(join(vault, "章 ver004.md"), "utf8"),
    "通常側での未保存編集",
  );
  console.log(
    "Shared history, IME, conflict, rename, next version and follow OK",
  );
  await page.evaluate(async () => {
    await app.workspace.revealLeaf(target.leaf);
    await app.vault.modify(
      target.base,
      "---\na: b\n---\n同じ段落\n消す行\n次の段落\n最後",
    );
    await app.vault.modify(target.file, "同じ段落\n次の段落\n最後");
  });
  await page.waitForFunction(
    () =>
      target.editor.result?.rows.some((r) => r.kind === "delete") &&
      target.editor.applied === target.editor.generation,
  );
  await delay(400);
  const offsets = await page.evaluate(() =>
    ["同じ段落", "次の段落", "最後"].map((text) => {
      const top = (v) =>
        [...v.dom.querySelectorAll(".cm-line")]
          .find((l) => l.textContent === text)
          .getBoundingClientRect().top;
      return top(target.editor.left) - top(target.editor.right);
    }),
  );
  console.log("Alignment", offsets);
  assert.ok(offsets.every((d) => Math.abs(d) < 2));
  if (process.env.DIFF_SCREENSHOT)
    await page.screenshot({ path: join(root, "view.png") });
  await page.setViewportSize({ width: 700, height: 700 });
  await page.waitForSelector(".ds-inline .ds-removed");
  assert.equal(await page.locator(".ds-inline.ds-swapped").count(), 0);
  await page.setViewportSize({ width: 1500, height: 920 });
  await page.waitForSelector(".ds-left .cm-content:visible");
  await page.waitForSelector(".ds-editors.ds-swapped:visible");
  await page.evaluate(async () => {
    studio.options.swapSides = false;
    await studio.update();
    if ([...studio.views].some((v) => v.contentEl.querySelector(".ds-swapped")))
      throw Error("Some tabs still swapped");
  });
  await page.evaluate(async () => {
    const lines = Array.from(
      { length: 500 },
      (_, i) => String(i).padStart(3, "0") + "小説の一節".repeat(19) + "。",
    );
    const a = lines.join("\n");
    const b = lines
      .map((s, i) => (i % 5 ? s : s.replace("小説", "物語")))
      .join("\n");
    await app.vault.create("長編 ver001.md", a);
    const file = await app.vault.create("長編 ver002.md", b);
    window.t0 = performance.now();
    await studio.previous(file);
    window.long = [...studio.views].at(-1);
  });
  await page.waitForFunction(
    () => long.editor.result?.hunks.length === 100 && !long.editor.measureFrame,
  );
  console.log(
    "50k initial (including open and reads)",
    await page.evaluate(() => performance.now() - t0),
  );
  await page.evaluate(async () => {
    const e = long.editor;
    e.options.delay = 0;
    const start = performance.now();
    e.right.dispatch({ changes: { from: 0, insert: "あ" } });
    window.inputTime = performance.now() - start;
    window.t1 = performance.now();
  });
  await page.waitForFunction(
    () =>
      long.editor.generation === long.editor.applied &&
      !long.editor.measureFrame,
  );
  console.log(
    "50k recalc",
    await page.evaluate(() => ({
      input: inputTime,
      render: performance.now() - t1,
    })),
  );
  await page.evaluate(async () => {
    await long.session.flush();
    long.leaf.detach();
  });
  const bom = "書式 ver002.md";
  const formatted = "\uFEFF---\r\ntitle: 猫\r\n---\r\n　か\u3099く  \r\n";
  writeFileSync(join(vault, bom), formatted);
  await page.waitForFunction((name) => !!app.vault.getFileByPath(name), bom);
  await page.evaluate(async (name) => {
    const f = app.vault.getFileByPath(name);
    const base = await app.vault.create("書式 ver001.md", "前");
    await studio.open(f, base);
    window.docView = [...studio.views].at(-1);
    const e = docView.editor.right;
    e.dispatch({ changes: { from: e.state.doc.length, insert: "末尾" } });
    await docView.session.flush();
  }, bom);

  assert.equal(readFileSync(join(vault, bom), "utf8"), formatted + "末尾");
  await page.evaluate(async () => {
    const v = docView,
      e = v.editor.right;
    e.dispatch({ changes: { from: e.state.doc.length, insert: "！" } });
    await app.vault.modify(v.file, "外部の内容");
    await v.session.flush();
    if (v.session.status !== "conflict") throw Error("conflict");
    v.leaf.detach();
  });
  await delay(300);
  let cancelled = false;
  for (const tab of browser.contexts()[0].pages())
    for (const frame of tab.frames()) {
      const cancel = frame.getByRole("button", {
        name: "キャンセル",
        exact: true,
      });
      if (await cancel.isVisible()) {
        await cancel.click();
        cancelled = true;
        break;
      }
    }
  if (!cancelled) await page.keyboard.press("Escape");
  await page.waitForFunction(() =>
    [...studio.views].some(
      (v) => v.session === docView.session && v !== docView,
    ),
  );
  await page.evaluate(async () => {
    const v = [...studio.views].find((v) => v.session === docView.session);
    if (!v.editor.right.state.doc.toString().endsWith("末尾！"))
      throw Error("lost on close");
    await v.session.resolve();
    await app.vault.delete(v.file);
    if (v.session.status !== "deleted" || v.session.editable)
      throw Error("not deleted");
    await v.saveAs("書式 ver002.md");
  });
  assert.equal(readFileSync(join(vault, bom), "utf8"), "外部の内容");
  console.log("BOM/CRLF, conflict on close and restoration OK");
  const perf = await page.evaluate(async () => {
    const lines = Array.from(
      { length: 5000 },
      (_, i) => String(i).padStart(4, "0") + "小説の一節".repeat(19) + "。",
    );
    const a = lines.join("\n"),
      b = lines
        .map((s, i) => (i % 50 ? s : s.replace("小説", "物語")))
        .join("\n");
    const base = await app.vault.create("大作 ver001.md", a);
    const file = await app.vault.create("大作 ver002.md", b);
    await studio.open(file, base);
    const v = [...studio.views].at(-1);
    let last = performance.now(),
      worst = 0;
    const start = last;
    do {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const t = performance.now();
      worst = Math.max(worst, t - last);
      last = t;
      if (t - start > 4000) throw Error("render timeout");
    } while (v.editor.applied !== v.editor.generation || v.editor.measureFrame);
    return { worst, total: last - start, worker: !!v.editor.worker };
  });
  console.log("500k rendering", perf);
  assert.ok(perf.worker);
  await page.evaluate(async () => {
    const before = [
      "彼は静かに歩いた。",
      "分かっている。",
      "私は昨日学校へ行った。",
      "「待って」と言った。",
      "　朝が来た。",
      "彼は立ち上がり、窓を開けた。",
      "𠮷野家に行く。",
      "｜魔法《まほう》",
      "……",
      "雨が降っていた。\n「はい」",
    ];
    const after = [
      "彼はゆっくりと歩いた。",
      "わかっている。",
      "僕は今日、学校に行った。",
      "「待って！」と言った。",
      "朝が来た。",
      "彼は立ち上がった。\n窓を開けた。",
      "吉野家に行く。",
      "｜魔術《まじゅつ》",
      "――",
      "彼女は笑った。\n「いや」",
    ];
    const body = (xs) => xs.map((s, i) => s + "\n区切り" + i).join("\n");
    const base = await app.vault.create("例 ver001.md", body(before));
    const file = await app.vault.create("例 ver002.md", body(after));
    await studio.open(file, base);
    window.examples = [...studio.views].at(-1).editor;
  });
  await page.waitForFunction(() => examples.applied === examples.generation);
  const actual = await page.evaluate(() =>
    examples.result.rows.flatMap((r) =>
      r.kind === "add" || r.kind === "delete"
        ? [r.kind]
        : r.changes.map((c) => [
            examples.left.state.sliceDoc(c.a, c.b),
            examples.right.state.sliceDoc(c.x, c.y),
          ]),
    ),
  );
  assert.deepEqual(actual, [
    ["静かに", "ゆっくりと"],
    ["分か", "わか"],
    ["私", "僕"],
    ["昨日", "今日、"],
    ["へ", "に"],
    ["", "！"],
    ["　", ""],
    ["り、", "った。\n"],
    ["𠮷", "吉"],
    ["｜魔法《まほう》", "｜魔術《まじゅつ》"],
    ["……", "――"],
    "delete",
    "add",
    ["はい", "いや"],
  ]);
  await page.evaluate(async () => {
    const e = examples;
    e.right.dispatch({ selection: { anchor: 0 } });
    if (
      !e.revert() ||
      !e.right.state.doc.toString().startsWith("彼は静かに歩いた。")
    )
      throw Error("revert");
    e.session.history(true);
    if (!e.right.state.doc.toString().startsWith("彼はゆっくりと歩いた。"))
      throw Error("revert undo");
    await e.session.flush();
  });
  console.log("Electron §4.4 and hunk revert OK");
  await page.evaluate(async () => {
    const plain = await app.vault.create("無印.md", "章の最初");
    studio.options.plain = "latest";
    await studio.update();
    await studio.next(plain);
    window.plainView = [...studio.views].at(-1);
    if (plainView.file !== plain || plainView.base.name !== "無印 ver001.md")
      throw Error("plain latest initial");
    plainView.editor.right.dispatch({ changes: { from: 0, insert: "改稿" } });
    await studio.next(plain, plainView);
    if (
      plainView.base.name !== "無印 ver002.md" ||
      (await app.vault.read(plainView.base)) !== "改稿章の最初"
    )
      throw Error("plain latest save");
    studio.options.plain = "oldest";
    await studio.update();
    if (!plainView.editor.right.state.readOnly)
      throw Error("settings did not lock old version");
    studio.options.plain = "exclude";
    await studio.update();
    if (plainView.editor.right.state.readOnly)
      throw Error("settings did not unlock");
    plainView.editor.right.dispatch({ changes: { from: 0, insert: "追記" } });
    plainView.leaf.detach();
  });
  await page.waitForFunction(async () =>
    (await app.vault.read(plainView.file)).startsWith("追記"),
  );
  console.log("Unmarked versions, settings changes and flush on close OK");
  assert.deepEqual(errors, []);
} finally {
  if (browser) {
    const cdp = await browser.newBrowserCDPSession().catch(() => null);
    await cdp?.send("Browser.close").catch(() => {});
    await browser.close();
  }
  if (proc.exitCode === null) proc.kill();
}
