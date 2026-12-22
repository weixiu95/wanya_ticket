import { build } from "esbuild";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
const ROOT = process.cwd();
await build({
  stdin: {
    contents: `
import { readFileSync } from "node:fs";
import { decodePngRgba } from "./src/main/automation/play-badge";
import { readCountdownDigits } from "./src/main/automation/ad-layers";
import { cropImage } from "./src/main/automation/image-util";
const img = decodePngRgba(readFileSync(process.argv[2]));
const corner = cropImage(img, 0, Math.floor(img.height*0.6), Math.floor(img.width*0.3), Math.floor(img.height*0.35));
console.log("corner digits:", readCountdownDigits(corner));
const hit = cropImage(img, 138-90, 765-50, 180, 100);
console.log("tpl-hit digits:", readCountdownDigits(hit));
const tl = cropImage(img, 0, Math.floor(img.height*0.04), Math.floor(img.width*0.4), Math.floor(img.height*0.18));
console.log("top-left digits:", readCountdownDigits(tl));
`,
    resolveDir: ROOT, loader: "ts",
  },
  bundle: true, platform: "node", format: "cjs", outfile: join(ROOT, "dist", "probe-rcd.cjs"),
});
spawnSync(process.execPath, [join(ROOT, "dist", "probe-rcd.cjs"), ...process.argv.slice(2)], { stdio: "inherit" });
