import { build } from "esbuild";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
const ROOT = process.cwd();
await build({
  stdin: {
    contents: `
import { readFileSync } from "node:fs";
import { decodePngRgba } from "./src/main/automation/play-badge";
import { findAdGlyphs } from "./src/main/automation/ad-glyphs";
import { cropImage } from "./src/main/automation/image-util";
const img = decodePngRgba(readFileSync(process.argv[2]));
for (const [name, c] of [
  ["full", img],
  ["x-zone", cropImage(img, 700, 520, 340, 260)],
  ["x-tight", cropImage(img, 900, 580, 130, 130)],
]) {
  const g = findAdGlyphs(c);
  console.log(name, c.width + "x" + c.height, g.map(t => t.kind + "@" + t.x + "," + t.y + ":" + t.score.toFixed(2)).join(" ") || "(none)");
}
`,
    resolveDir: ROOT,
    loader: "ts",
  },
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile: join(ROOT, "dist", "probe-x.cjs"),
});
for (const f of process.argv.slice(2)) {
  console.log("== " + f);
  spawnSync(process.execPath, [join(ROOT, "dist", "probe-x.cjs"), f], { stdio: "inherit" });
}
