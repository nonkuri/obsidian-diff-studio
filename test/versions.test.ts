import { test } from "node:test";
import assert from "node:assert/strict";
import { defaults, presets, loadOptions, type Options } from "../src/options";
import { VersionResolver } from "../src/versions";
const make = (ids = [0], o: Partial<Options> = {}) =>
  new VersionResolver({
    ...defaults,
    rules: ids.map((i) => ({
      enabled: true,
      kind: "template",
      pattern: presets[i],
    })),
    ...o,
  });
test("初期化ごとに命名規則の配列と要素を分離する", () => {
  const a = loadOptions(null),
    b = loadOptions(a);
  a.rules[0].pattern = "新しいひな形";
  a.rules.length = 0;
  assert.equal(defaults.rules[0].pattern, presets[0]);
  assert.equal(b.rules[0].pattern, presets[0]);
});
test("ひな形、優先順位、区切り文字", () => {
  const v = make();
  for (const suffix of [
    " ver001",
    " Ver001",
    " VER001",
    " ver1",
    " ver0001",
    "ver001",
    "_ver001",
    "　ver001",
    " ｖｅｒ００１",
  ]) {
    const p = v.parse("第3章" + suffix + ".md");
    assert.equal(p?.base, "第3章");
    assert.equal(p.key, 1);
  }
  const strict = make([0], { ignoreCase: false, separators: false });
  for (const name of [
    "第3章_ver001.md",
    "第3章 Ver001.md",
    "第3章ver1.md",
    "第3章_2.md",
    "chapter3.md",
  ])
    assert.ok(strict.parse(name)?.plain);
  assert.equal(v.parse("第3章 ver2 ver001.md")?.base, "第3章 ver2");
  assert.equal(v.parse("か\u3099 ver1.md")?.base, "が");
  const mixed = make([0, 1, 2, 3, 4, 5]);
  for (const [i, suffix] of [
    " ver001",
    "_v2",
    " (2)",
    "_第2稿",
    "_20261218",
    "_2026-12-18_2130",
  ].entries())
    assert.equal(mixed.parse("第3章" + suffix + ".md")?.rule, i);
  assert.ok(mixed.parse("第3章_20260229.md")?.plain);
  assert.equal(mixed.parse("第3章_第十二稿.md")?.key, 12);
  assert.equal(mixed.parse("第3章_初稿.md")?.key, 1);
  assert.equal(
    mixed.parse("第3章_最終稿.md")?.key,
    mixed.parse("第3章_決定稿.md")?.key,
  );
  assert.throws(() => mixed.next("第3章_最終稿.md", []));
  for (const s of [
    "【退避】第3章 ver002 20261218-213045.md",
    "【退避】第3章 ver002 20261218-213045 (2).md",
    "第3章 ver2.txt",
  ])
    assert.equal(mixed.parse(s), null);
});
test("印のない原稿は既定で最新版とし、保存済みの設定は維持する", () => {
  const v = new VersionResolver(loadOptions(null));
  const names = ["第3章.md", "第3章 ver002.md"];
  const current = v.resolve("第3章.md", names);
  assert.equal(current.previous[0].name, "第3章 ver002.md");
  assert.equal(v.resolve("第3章 ver002.md", names).editable, false);
  assert.deepEqual(v.next("第3章.md", names), {
    name: "第3章 ver003.md",
    keepRight: true,
  });
  assert.equal(loadOptions({ swapSides: true }).plain, "latest");
  for (const plain of ["exclude", "oldest"] as const)
    assert.equal(loadOptions({ plain }).plain, plain);
});
test("重複、別系列、次の版", () => {
  const v = make([0, 1], { plain: "exclude" });
  const names = [
    "章 ver002.md",
    "章_Ver2.md",
    "章 ver10.md",
    "章_v2.md",
    "章_v3.md",
    "章.md",
  ];
  const r = v.resolve(names[2], names);
  assert.equal(r.previous.length, 2);
  assert.equal(r.duplicate, true);
  assert.equal(v.resolve(names[4], names).previous[0].name, names[3]);
  assert.equal(v.resolve(names[0], names).editable, false);
  assert.equal(v.resolve(names[0], names.slice(0, 2)).editable, true);
  assert.throws(() => v.next(names[0], names));
  assert.throws(() => v.next("章.md", names));
  assert.equal(v.next("第3章_Ver002.md", []).name, "第3章 ver003.md");
  assert.equal(v.next("第3章 ver999.md", []).name, "第3章 ver1000.md");
  assert.equal(make([3]).next("章_第十二稿.md", []).name, "章_第13稿.md");
  assert.equal(
    make([5]).next("章.md", [], new Date(2026, 11, 18, 21, 30)).name,
    "章_2026-12-18_2130.md",
  );
  const latest = make([0, 1], { plain: "latest" });
  assert.deepEqual(latest.next("章.md", names), {
    name: "章 ver011.md",
    keepRight: true,
  });
  const oldest = make([0], { plain: "oldest" });
  assert.throws(() => oldest.next("章.md", names));
  for (const u of [v, oldest])
    assert.deepEqual(u.next("章.md", []), {
      name: "章 ver001.md",
      keepRight: false,
    });
  assert.equal(v.resolve("章 ver1000.md", names).previous[0].key, 10);
});
test("1000 ファイル", () => {
  const v = make(),
    names = Array.from({ length: 1000 }, (_, i) => "章 ver" + i + ".md");
  const t = performance.now();
  assert.equal(v.resolve(names[999], names).previous[0].key, 998);
  console.log("版判定", performance.now() - t, "ms");
});
test("ひな形の全角桁指定と原稿名の実際の位置", () => {
  const template = (pattern: string) =>
    make([], { rules: [{ pattern, kind: "template", enabled: true }] });
  assert.equal(
    template("{原稿名} ｖｅｒ{番号:３}").next("章 ver001.md", []).name,
    "章 ｖｅｒ002.md",
  );
  const v = template("A_{原稿名} ver{番号:3}");
  assert.equal(v.parse("A_Ａ ver001.md")?.base, "Ａ");
  assert.equal(v.next("A_Ａ ver001.md", []).name, "A_Ａ ver002.md");
  assert.equal(template("{番号}_{原稿名}").parse("1_１.md")?.base, "１");
});
test("2 ファイル比較の順序は印なし、決定稿、文字列キー、同順位を区別する", () => {
  const v = make([3], { plain: "latest" });
  assert.ok(v.resolve("章.md", ["章_決定稿.md"]).isOlder("章_決定稿.md"));
  assert.ok(
    !v.resolve("章_最終稿.md", ["章_決定稿.md"]).isOlder("章_決定稿.md"),
  );
  const rules = [
    {
      pattern: "^(?<base>.+)_(?<ver>rev.)$",
      kind: "string" as const,
      enabled: true,
    },
  ];
  for (const plain of ["oldest", "latest"] as const) {
    const r = make([], { plain, rules });
    assert.equal(
      r.resolve("章.md", ["章_revB.md"]).isOlder("章_revB.md"),
      plain === "latest",
    );
    assert.equal(
      r.resolve("章_revB.md", ["章.md"]).isOlder("章.md"),
      plain === "oldest",
    );
    assert.ok(!r.resolve("章.md", ["別_revA.md"]).isOlder("別_revA.md"));
  }
});

test("正規表現は判定のみで使い、版の作成には使わない", () => {
  const v = make([], {
    rules: [
      {
        pattern: "^(?<base>.+)改(?<ver>[0-9]+)$",
        kind: "number",
        enabled: true,
      },
      { pattern: presets[0], kind: "template", enabled: true },
    ],
  });
  assert.equal(
    v.resolve("海改20.md", ["海改3.md", "海改10.md"]).previous[0].key,
    10,
  );
  assert.throws(() => v.next("海改20.md", []));
  assert.equal(v.next("島.md", []).name, "島 ver001.md");
});
