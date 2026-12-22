import { build } from "esbuild";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
const ROOT = process.cwd();
await build({
  stdin: {
    contents: `
import { readFileSync } from "node:fs";
import { decodePngRgba } from "./src/main/automation/play-badge";
import { debugCornerBlobs } from "./src/main/automation/ad-glyphs";
console.log(debugCornerBlobs(decodePngRgba(readFileSync(process.argv[2]))));
`,
    resolveDir: ROOT,
    loader: "ts",
  },
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile: join(ROOT, "dist", "probe-blobs.cjs"),
});
spawnSync(process.execPath, [join(ROOT, "dist", "probe-blobs.cjs"), process.argv[2]], { stdio: "inherit" });
