import { build } from "esbuild";
import { readFile } from "node:fs/promises";
const common = {
  bundle: true,
  target: "es2022",
  minify: true,
  legalComments: "inline",
};
const worker = await build({
  ...common,
  entryPoints: ["src/worker.ts"],
  write: false,
});
const packages = [
  "diff",
  "@codemirror/commands",
  "@codemirror/language",
  "@codemirror/search",
  "@lezer/common",
  "@lezer/highlight",
  "@lezer/lr",
  "crelt",
  "style-mod",
];
const licenses = await Promise.all(
  packages.map(
    async (name) =>
      name +
      "\n" +
      (await readFile("node_modules/" + name + "/LICENSE", "utf8")),
  ),
);
await build({
  ...common,
  entryPoints: ["src/main.ts"],
  outfile: "main.js",
  format: "cjs",
  external: ["obsidian", "@codemirror/state", "@codemirror/view"],
  banner: { js: "/*\n" + licenses.join("\n") + "\n*/" },
  define: { WORKER_CODE: JSON.stringify(worker.outputFiles[0].text) },
});
