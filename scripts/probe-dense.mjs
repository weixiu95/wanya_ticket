import { build } from "esbuild";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
const ROOT = process.cwd();
await build({
  stdin: {
    contents: `
import { encodePngRgba } from "./src/main/automation/image-util";
import { readFileSync, writeFileSync } from "node:fs";
import { scanTaskIcons, pickRouletteBlob } from "./src/main/automation/home-cleaner";
const W = 1236, H = 2664;
const img = { width: W, height: H, data: new Uint8Array(W*H*4) };
for (let i = 0; i < W*H; i++) { img.data[i*4]=245; img.data[i*4+1]=245; img.data[i*4+2]=245; img.data[i*4+3]=255; }
function rect(x0,y0,x1,y1,c){ for(let y=y0;y<y1;y++)for(let x=x0;x<x1;x++){const i=(y*W+x)*4;img.data[i]=c[0];img.data[i+1]=c[1];img.data[i+2]=c[2];}}
// 三张任务卡图标：中心约 189/618/1047，图标本体 y 1830~1950（实心蓝）
const blue=[60,120,230];
rect(560,1830,680,1950,blue);
rect(130,1830,250,1950,blue);
rect(990,1830,1110,1950,blue);
// 横幅压在中间卡上方：同一列簇内 y 1700~1760 的稀疏蓝字（模拟文字笔画，只占 30% 像素）
for (let y=1700;y<1760;y++) for (let x=560;x<680;x++) if ((x+y)%3===0) { const i=(y*W+x)*4; img.data[i]=blue[0];img.data[i+1]=blue[1];img.data[i+2]=blue[2]; }
writeFileSync("captures/dense_case.png", encodePngRgba(img as never));
const r = scanTaskIcons(readFileSync("captures/dense_case.png"));
console.log("blobs=", JSON.stringify(r.blobs));
console.log("pick=", JSON.stringify(pickRouletteBlob(r.blobs, r.width)));
`,
    resolveDir: ROOT, loader: "ts",
  },
  bundle: true, platform: "node", format: "cjs", outfile: join(ROOT, "dist", "probe-dense.cjs"),
});
spawnSync(process.execPath, [join(ROOT, "dist", "probe-dense.cjs")], { stdio: "inherit" });
