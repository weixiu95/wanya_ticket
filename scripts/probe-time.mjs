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
const img = decodePngRgba(readFileSync(process.argv[2]));
const t0 = Date.now();
for (let i=0;i<10;i++) findAdGlyphs(img);
console.log("findAdGlyphs avg", ((Date.now()-t0)/10).toFixed(1) + "ms");
`,
    resolveDir: ROOT, loader: "ts",
  },
  bundle: true, platform: "node", format: "cjs", outfile: join(ROOT, "dist", "probe-time.cjs"),
});
spawnSync(process.execPath, [join(ROOT, "dist", "probe-time.cjs"), process.argv[2]], { stdio: "inherit" });
