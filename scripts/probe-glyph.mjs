import { build } from "esbuild";
import { resolve, dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
const ROOT = process.cwd();
await build({
  stdin: {
    contents: `
import { readFileSync } from "node:fs";
import { decodePngRgba } from "./src/main/automation/play-badge";
import { findAdGlyphs } from "./src/main/automation/ad-glyphs";
import { readCountdownDigits } from "./src/main/automation/ad-layers";
import { cropImage } from "./src/main/automation/image-util";
const files = process.argv.slice(2);
for (const f of files) {
  const img = decodePngRgba(readFileSync(f));
  if (!img) { console.log(f, "decode fail"); continue; }
  const glyphs = findAdGlyphs(img);
  console.log(f, "glyphs:", glyphs.map(g => g.kind + "@" + g.x + "," + g.y + ":" + g.score.toFixed(2) + " s" + g.size).join(" "));
  const corner = cropImage(img, 0, Math.floor(img.height*0.6), Math.floor(img.width*0.3), Math.floor(img.height*0.35));
  console.log("  corner digits:", readCountdownDigits(corner));
}
`,
    resolveDir: ROOT,
    loader: "ts",
  },
  bundle: true, platform: "node", format: "cjs", outfile: join(ROOT, "dist", "probe-glyph.cjs"),
});
spawnSync(process.execPath, [join(ROOT, "dist", "probe-glyph.cjs"), ...process.argv.slice(2)], { stdio: "inherit" });
