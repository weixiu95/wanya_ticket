import { build } from "esbuild";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
const ROOT = process.cwd();
await build({
  stdin: {
    contents: `
import { readFileSync, writeFileSync } from "node:fs";
import { encodePngRgba } from "./src/main/automation/image-util";
type Img = { width: number; height: number; data: Uint8Array };
function canvas(w: number, h: number, bg: number[]): Img { const data = new Uint8Array(w*h*4); for (let i=0;i<w*h;i++){data[i*4]=bg[0];data[i*4+1]=bg[1];data[i*4+2]=bg[2];data[i*4+3]=255;} return {width:w,height:h,data}; }
function put(image: Img, x: number, y: number, color: number[]): void { if (x<0||y<0||x>=image.width||y>=image.height) return; const i=(y*image.width+x)*4; image.data[i]=color[0];image.data[i+1]=color[1];image.data[i+2]=color[2];image.data[i+3]=255; }
function drawRing(image: Img, cx: number, cy: number, size: number, color: number[]): void { const radius=size/2; const thick=Math.max(3,Math.round(size*0.13));
  for(let a=0;a<360;a++){ const rad=a*Math.PI/180; const x=Math.round(cx+Math.cos(rad)*radius), y=Math.round(cy+Math.sin(rad)*radius);
    for(let dy=-thick;dy<=thick;dy++)for(let dx=-thick;dx<=thick;dx++) if(dx*dx+dy*dy<=thick*thick) put(image,x+dx,y+dy,color);} }
const image = canvas(1236, 2664, [12,12,14]);
drawRing(image,1140,280,76,[255,255,255]);
writeFileSync("captures/ring_only.png", encodePngRgba(image as never));
`,
    resolveDir: ROOT, loader: "ts",
  },
  bundle: true, platform: "node", format: "cjs", outfile: join(ROOT, "dist", "probe-ring5.cjs"),
});
spawnSync(process.execPath, [join(ROOT, "dist", "probe-ring5.cjs")], { stdio: "inherit" });
