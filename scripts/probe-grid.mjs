import { build } from "esbuild";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
const ROOT = process.cwd();
await build({
  stdin: {
    contents: `
import { readFileSync } from "node:fs";
import { decodePngRgba } from "./src/main/automation/play-badge";
import { debugGridNear } from "./src/main/automation/ad-glyphs";
const img = decodePngRgba(readFileSync(process.argv[2]));
console.log(debugGridNear(img, Number(process.argv[3]), Number(process.argv[4]), Number(process.argv[5] ?? 44)));
`,
    resolveDir: ROOT, loader: "ts",
  },
  bundle: true, platform: "node", format: "cjs", outfile: join(ROOT, "dist", "probe-grid.cjs"),
});
spawnSync(process.execPath, [join(ROOT, "dist", "probe-grid.cjs"), ...process.argv.slice(2)], { stdio: "inherit" });
