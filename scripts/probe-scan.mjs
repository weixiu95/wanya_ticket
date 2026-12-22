import { build } from "esbuild";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
const ROOT = process.cwd();
await build({
  stdin: {
    contents: `
import { readFileSync } from "node:fs";
import { scanTaskIcons, pickRouletteBlob } from "./src/main/automation/home-cleaner";
for (const f of process.argv.slice(2)) {
  const r = scanTaskIcons(readFileSync(f));
  console.log(f, "w=" + r.width, "blobs=" + JSON.stringify(r.blobs), "pick=" + JSON.stringify(pickRouletteBlob(r.blobs, r.width || 1236)));
}
`,
    resolveDir: ROOT, loader: "ts",
  },
  bundle: true, platform: "node", format: "cjs", outfile: join(ROOT, "dist", "probe-scan.cjs"),
});
spawnSync(process.execPath, [join(ROOT, "dist", "probe-scan.cjs"), ...process.argv.slice(2)], { stdio: "inherit" });
