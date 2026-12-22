import { build } from "esbuild";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
const ROOT = process.cwd();
await build({
  stdin: {
    contents: `
import { readFileSync } from "node:fs";
import { decodePngRgba } from "./src/main/automation/play-badge";
import { verifyGlyphAt } from "./src/main/automation/ad-glyphs";
const img = decodePngRgba(readFileSync(process.argv[2]));
for (const [x, y] of [[1010,640],[1000,630],[1020,650],[995,645]]) {
  for (const s of [24, 32, 40, 48, 56]) {
    console.log("close@" + x + "," + y + " size" + s, "score=" + verifyGlyphAt(img, {x, y}, s, "close").toFixed(2));
  }
}
`,
    resolveDir: ROOT,
    loader: "ts",
  },
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile: join(ROOT, "dist", "probe-x2.cjs"),
});
spawnSync(process.execPath, [join(ROOT, "dist", "probe-x2.cjs"), process.argv[2]], { stdio: "inherit" });
