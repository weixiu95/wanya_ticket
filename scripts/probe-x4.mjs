import { build } from "esbuild";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
const ROOT = process.cwd();
await build({
  stdin: {
    contents: `
import { readFileSync } from "node:fs";
import { decodePngRgba } from "./src/main/automation/play-badge";
import { verifyGlyphAt, findAdGlyphs } from "./src/main/automation/ad-glyphs";
const img = decodePngRgba(readFileSync(process.argv[2]));
for (const [x, y] of [[1010,643],[1008,645],[1012,640]]) {
  for (const s of [16, 18, 20, 22, 24]) {
    console.log("close@" + x + "," + y + " s" + s, verifyGlyphAt(img, {x, y}, s, "close").toFixed(2));
  }
}
console.log("minRatio 0.014:", findAdGlyphs(img, 0.014, 0.11).map(g => g.kind + "@" + g.x + "," + g.y + ":" + g.score.toFixed(2)).join(" "));
console.log("minRatio 0.02:", findAdGlyphs(img, 0.02, 0.11).map(g => g.kind + "@" + g.x + "," + g.y + ":" + g.score.toFixed(2)).join(" "));
`,
    resolveDir: ROOT, loader: "ts",
  },
  bundle: true, platform: "node", format: "cjs", outfile: join(ROOT, "dist", "probe-x4.cjs"),
});
spawnSync(process.execPath, [join(ROOT, "dist", "probe-x4.cjs"), ...process.argv.slice(2)], { stdio: "inherit" });
