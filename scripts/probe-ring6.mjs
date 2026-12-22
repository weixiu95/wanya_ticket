import { build } from "esbuild";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
const ROOT = process.cwd();
await build({
  stdin: {
    contents: `
import { readFileSync } from "node:fs";
import { decodePngRgba } from "./src/main/automation/play-badge";
import { debugBlobGrids } from "./src/main/automation/ad-glyphs";
const img = decodePngRgba(readFileSync(process.argv[2]));
console.log(debugBlobGrids(img));
`,
    resolveDir: ROOT, loader: "ts",
  },
  bundle: true, platform: "node", format: "cjs", outfile: join(ROOT, "dist", "probe-ring6.cjs"),
});
spawnSync(process.execPath, [join(ROOT, "dist", "probe-ring6.cjs"), process.argv[2]], { stdio: "inherit" });
