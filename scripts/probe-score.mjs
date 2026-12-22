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
const x = Number(process.argv[3]), y = Number(process.argv[4]);
for (const s of [30,36,42,48,54,60,66,72]) console.log("@" + x + "," + y + " s" + s, verifyGlyphAt(img, {x, y}, s, "close").toFixed(2));
`,
    resolveDir: ROOT, loader: "ts",
  },
  bundle: true, platform: "node", format: "cjs", outfile: join(ROOT, "dist", "probe-score.cjs"),
});
spawnSync(process.execPath, [join(ROOT, "dist", "probe-score.cjs"), ...process.argv.slice(2)], { stdio: "inherit" });
