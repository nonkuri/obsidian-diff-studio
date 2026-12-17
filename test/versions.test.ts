import { test } from "node:test";
import assert from "node:assert/strict";
import { defaults, presets, type Options } from "../src/options";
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
test("重複、別系列、次の版", () => {
  const v = make([0, 1]);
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
