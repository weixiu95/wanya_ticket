import { build } from "esbuild";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
const ROOT = process.cwd();
await build({
  stdin: {
    contents: `
import { readFileSync } from "node:fs";
import { decodePngRgba } from "./src/main/automation/play-badge";
const img = decodePngRgba(readFileSync(process.argv[2]));
function px(x, y) {
  const i = (y * img.width + x) * 4;
  return [img.data[i], img.data[i+1], img.data[i+2]];
}
function sat(c) {
  const max = Math.max(...c), min = Math.min(...c);
  return max === 0 ? 0 : (max - min) / max;
}
// X 笔画与周围背景采样
for (const [x, y] of [[1008,638],[1010,640],[1012,642],[1014,644],[1016,646],[1018,648],[1010,634],[1004,644],[995,650],[1020,635],[1030,660],[990,630]]) {
  const c = px(x, y);
  console.log(x + "," + y, "rgb=" + c.join(","), "gray=" + Math.round((c[0]+c[1]+c[2])/3), "sat=" + sat(c).toFixed(2));
}
`,
    resolveDir: ROOT, loader: "ts",
  },
  bundle: true, platform: "node", format: "cjs", outfile: join(ROOT, "dist", "probe-px.cjs"),
});
spawnSync(process.execPath, [join(ROOT, "dist", "probe-px.cjs"), ...process.argv.slice(2)], { stdio: "inherit" });
