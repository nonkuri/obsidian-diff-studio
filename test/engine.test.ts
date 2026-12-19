import { test } from "node:test";
import assert from "node:assert/strict";
import { DiffEngine } from "../src/engine";
import { tokens, sentences } from "../src/inline";
import { defaults, type Options } from "../src/options";
const engine = new DiffEngine();
const compare = (a: string, b: string, options: Partial<Options> = {}) =>
  engine.compare(a, b, { ...defaults, ...options });
function spans(a: string, b: string, o: Partial<Options> = {}) {
  return compare(a, b, o).rows.flatMap((r) =>
    r.changes.map((s) => [a.slice(s.a, s.b), b.slice(s.x, s.y)]),
  );
}
const cases: [string, string, string[][]][] = [
  ["彼は静かに歩いた。", "彼はゆっくりと歩いた。", [["静かに", "ゆっくりと"]]],
  ["分かっている。", "わかっている。", [["分か", "わか"]]],
  [
    "私は昨日学校へ行った。",
    "僕は今日、学校に行った。",
    [
      ["私", "僕"],
      ["昨日", "今日、"],
      ["へ", "に"],
    ],
  ],
  ["「待って」と言った。", "「待って！」と言った。", [["", "！"]]],
  ["　朝が来た。", "朝が来た。", [["　", ""]]],
  [
    "彼は立ち上がり、窓を開けた。",
    "彼は立ち上がった。\n窓を開けた。",
    [["り、", "った。\n"]],
  ],
  ["𠮷野家に行く。", "吉野家に行く。", [["𠮷", "吉"]]],
  [
    "｜魔法《まほう》",
    "｜魔術《まじゅつ》",
    [["｜魔法《まほう》", "｜魔術《まじゅつ》"]],
  ],
  ["「はい」", "「いや」", [["はい", "いや"]]],
  ["……", "――", [["……", "――"]]],
  ["昨日は雨。今日は晴れ。", "今日は晴れ。", [["昨日は雨。", ""]]],
  ["行なう", "行う", [["な", ""]]],
  ["昨日は、雨", "昨日は。雨", [["、", "。"]]],
  ["か\u3099き👩‍💻さん", "がき😊さん", [["👩‍💻", "😊"]]],
  ["今日は……だ", "今日は…………だ", [["……", "…………"]]],
  [
    "《《赤い》》空が広がる。",
    "《《青い》》空が広がる。",
    [["《《赤い》》", "《《青い》》"]],
  ],
];
for (const [a, b, want] of cases)
  test(a, () => assert.deepEqual(spans(a, b), want));
test("全角・半角の縦線で指定したルビは読みだけの変更でも全体をまとめる", () => {
  for (const bar of ["｜", "|"]) {
    const before = bar + "ひかり《明かり》";
    const after = bar + "ひかり《灯り》";
    const line = (ruby: string) => "窓の外から" + ruby + "が差し込んできた。";
    assert.deepEqual(spans(line(before), line(after)), [[before, after]]);
    assert.deepEqual(spans(line(before), line(after), { ruby: false }), [
      ["明かり", "灯り"],
    ]);
  }
});
test("ルビの前にある表の区切りを変更範囲に含めない", () => {
  for (const bar of ["｜", "|"]) {
    const cell = (ruby: string) => "| 例 | " + ruby + "が差し込んできた。 |";
    const before = bar + "ひかり《明かり》";
    const after = bar + "ひかり《灯り》";
    assert.deepEqual(spans(cell(before), cell(after)), [[before, after]]);
  }
});
test("段落の対応と結合", () => {
  const r = compare(
    "雨が降っていた。\n「はい」\n「何？」",
    "彼女は笑った。\n「いや」\n「何！」",
  );
  assert.deepEqual(
    r.rows.map((r) => r.kind),
    ["delete", "add", "replace", "replace"],
  );
  assert.equal(compare(cases[5][1], cases[5][0]).rows[0].kind, "join");
  assert.equal(
    compare("……\n昨日\n……\n猫\n……", "……\n昨日\n犬\n……\n猫\n……").hunks.length,
    1,
  );
});
test("空行を無視した分割・結合でも元の行にハイライトする", () => {
  const line = "朝が来たので彼は窓を開けて外を見た。";
  for (const gap of ["", "\n\n", "　\n \n"]) {
    const split = "朝が来たので彼は\n" + gap + "窓を閉めて外を見た。";
    assert.deepEqual(spans(line, split, { blanks: true }), [
      ["", "\n"],
      ["開け", "閉め"],
    ]);
    assert.deepEqual(spans(split, line, { blanks: true }), [
      ["\n", ""],
      ["閉め", "開け"],
    ]);
  }
});
test("段落の途中の行末空白を除外し、改行自体は残す", () => {
  const a = "彼は立ち上がり、窓を開けた。",
    b = "彼は立ち上がった。   \n窓を開けた。";
  assert.equal(
    spans(a, b)
      .map((s) => s[1])
      .join(""),
    "った。\n",
  );
  assert.equal(
    spans(b, a)
      .map((s) => s[0])
      .join(""),
    "った。\n",
  );
  assert.equal(
    spans(a, b, { trim: false })
      .map((s) => s[1])
      .join(""),
    "った。   \n",
  );
  assert.deepEqual(tokens("空　\n \n　", defaults).g, ["空", "\n", "\n"]);
});
test("変更が文境界をまたぐ場合は次の文末まで含めて変更率を計算する", () => {
  const a = "あいうえお。かきくけこ。",
    b = "あ。えおかきくけこ。";
  assert.deepEqual(spans(a, b, { sentence: 0.4 }), [
    ["あいうえ", "あ。え"],
    ["。", ""],
  ]);
  assert.deepEqual(spans(a, b, { sentence: 0.35 }), [[a, b]]);
  const tail = "次の文。";
  assert.deepEqual(spans(a + tail, b + tail, { grain: "sentence" }), [[a, b]]);
  const text = Array.from("前。中！」後。");
  assert.deepEqual(
    sentences(
      [
        { a: 1, b: 3, x: 1, y: 3 },
        { a: 3, b: 4, x: 3, y: 4 },
      ],
      text,
      text,
      0,
    ),
    [{ a: 0, b: 5, x: 0, y: 5 }],
  );
});
test("正規化と統計", () => {
  assert.equal(
    compare("\uFEFF---\r\nabc\r\n---\r\nか\u3099  \r\n\r\nＡ　１", "が\nA 1", {
      blanks: true,
      width: true,
      spaces: true,
    }).hunks.length,
    0,
  );
  for (const [a, b] of [
    ["！？", "!?"],
    ["　A", " A"],
    ["……", "......"],
    ["ｶﾅ", "カナ"],
  ])
    assert.equal(compare(a, b, { width: true }).hunks.length, 1);
  const [a, b] = cases[1];
  for (const grain of ["char", "word", "sentence"] as const) {
    const r = compare(a, b, { grain });
    assert.deepEqual([r.added, r.deleted], [1, 1]);
  }
  assert.deepEqual(spans(a, b, { grain: "char" }), [["分", "わ"]]);
  assert.deepEqual(spans(a, b, { grain: "sentence" }), [[a, b]]);
  assert.deepEqual(
    spans("猫が行く。雨。", "犬が行く。雨。", { sentence: 0.2 }),
    [["猫", "犬"]],
  );
  assert.deepEqual(
    spans("猫が行く。雨。", "犬が行く。雨。", { sentence: 0.19 }),
    [["猫が行く。", "犬が行く。"]],
  );
});
test("大きな置換と時間制限", () => {
  assert.ok(compare("a\n".repeat(501), "b\n".repeat(501)).simple);
  const bulk = (s: string) =>
    Array.from(
      { length: 50 },
      (_, i) => s.repeat(497) + String(i).padStart(3, "0"),
    ).join("\n");
  const start = performance.now();
  const result = compare(bulk("あ"), bulk("い"));
  console.log("50×500", performance.now() - start, "ms");
  assert.ok(performance.now() - start < 1800);
  assert.ok(result.hunks.length);
  assert.equal(
    compare("あ".repeat(2001) + "わ", "あ".repeat(2001) + "よ").added,
    1,
  );
});
