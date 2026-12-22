import { build } from "esbuild";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
const ROOT = process.cwd();
await build({
  stdin: {
    contents: `
import { readFileSync } from "node:fs";
import { decodePngRgba } from "./src/main/automation/play-badge";
import { debugGridNear, verifyGlyphAt } from "./src/main/automation/ad-glyphs";
const img = decodePngRgba(readFileSync(process.argv[2]));
for (const [x, y] of [[1015,645],[1005,650],[990,686],[1010,640]]) {
  console.log("== center", x, y);
  console.log(debugGridNear(img, x, y, 26));
  for (const s of [24, 28, 32]) console.log("  verify s" + s, verifyGlyphAt(img, {x, y}, s, "close").toFixed(2));
}
`,
    resolveDir: ROOT, loader: "ts",
  },
  bundle: true, platform: "node", format: "cjs", outfile: join(ROOT, "dist", "probe-x3.cjs"),
});
spawnSync(process.execPath, [join(ROOT, "dist", "probe-x3.cjs"), ...process.argv.slice(2)], { stdio: "inherit" });
