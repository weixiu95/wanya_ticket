import { build } from "esbuild";
import { resolve, dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
const ROOT = process.cwd();
await build({
  stdin: {
    contents: `
import { readFileSync, readdirSync } from "node:fs";
import { cropImage, frameDistance } from "./src/main/automation/image-util";
import { decodePngRgba } from "./src/main/automation/play-badge";
import { bottomLeftCountdown } from "./src/main/automation/play-badge";
const files = readdirSync("captures/verify").filter(f => f.endsWith(".png") && f.startsWith("ad")).sort();
let prevCorner = null;
for (const f of files) {
  const img = decodePngRgba(readFileSync("captures/verify/" + f));
  if (!img) { console.log(f, "decode fail"); continue; }
  const hit = bottomLeftCountdown(img);
  const corner = cropImage(img, 0, Math.floor(img.height*0.6), Math.max(1,Math.floor(img.width*0.3)), Math.floor(img.height*0.35));
  const dist = prevCorner ? frameDistance(prevCorner, corner).toFixed(2) : "-";
  const full = prevCorner2 ? frameDistance(prevCorner2, img).toFixed(2) : "-";
  prevCorner = corner; prevCorner2 = img;
  console.log(f, img.width + "x" + img.height, "blc=" + hit, "cornerDist=" + dist, "fullDist=" + full);
}
var prevCorner2 = null;
`,
    resolveDir: ROOT,
    loader: "ts",
  },
  bundle: true, platform: "node", format: "cjs", outfile: join(ROOT, "dist", "probe-blc.cjs"),
});
spawnSync(process.execPath, [join(ROOT, "dist", "probe-blc.cjs")], { stdio: "inherit" });
