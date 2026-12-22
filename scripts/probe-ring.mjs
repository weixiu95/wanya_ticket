import { build } from "esbuild";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
const ROOT = process.cwd();
await build({
  stdin: {
    contents: `
import { findAdGlyphs, debugCornerBlobs } from "./src/main/automation/ad-glyphs";
type Img = { width: number; height: number; data: Uint8Array };
function canvas(w: number, h: number, bg: number[]): Img { const data = new Uint8Array(w*h*4); for (let i=0;i<w*h;i++){data[i*4]=bg[0];data[i*4+1]=bg[1];data[i*4+2]=bg[2];data[i*4+3]=255;} return {width:w,height:h,data}; }
function put(image: Img, x: number, y: number, color: number[]): void { if (x<0||y<0||x>=image.width||y>=image.height) return; const i=(y*image.width+x)*4; image.data[i]=color[0];image.data[i+1]=color[1];image.data[i+2]=color[2];image.data[i+3]=255; }
function stroke(image: Img, x0: number, y0: number, x1: number, y1: number, thickness: number, color: number[]): void {
  const steps = Math.max(Math.abs(x1-x0), Math.abs(y1-y0))*2; const radius = Math.max(1, Math.round(thickness/2));
  for (let s=0;s<=steps;s++){ const t=steps===0?0:s/steps; const cx=Math.round(x0+(x1-x0)*t), cy=Math.round(y0+(y1-y0)*t);
    for(let dy=-radius;dy<=radius;dy++)for(let dx=-radius;dx<=radius;dx++) if(dx*dx+dy*dy<=radius*radius) put(image,cx+dx,cy+dy,color);}
}
function drawCross(image: Img, cx: number, cy: number, size: number, color: number[], thickness = Math.max(3, Math.round(size*0.13))): void { const half=Math.round(size/2); stroke(image,cx-half,cy-half,cx+half,cy+half,thickness,color); stroke(image,cx+half,cy-half,cx-half,cy+half,thickness,color); }
function drawRing(image: Img, cx: number, cy: number, size: number, color: number[]): void { const radius=size/2; const thick=Math.max(3,Math.round(size*0.13));
  for(let a=0;a<360;a++){ const rad=a*Math.PI/180; const x=Math.round(cx+Math.cos(rad)*radius), y=Math.round(cy+Math.sin(rad)*radius);
    for(let dy=-thick;dy<=thick;dy++)for(let dx=-thick;dx<=thick;dx++) if(dx*dx+dy*dy<=thick*thick) put(image,x+dx,y+dy,color);} }
const image = canvas(1236, 2664, [12,12,14]);
const cx=1140, cy=280;
drawRing(image,cx,cy,84,[255,255,255]);
drawCross(image,cx,cy,44,[255,255,255]);
console.log(debugCornerBlobs(image));
console.log("hits:", findAdGlyphs(image).map(h=>h.kind+"@"+h.x+","+h.y+":"+h.score.toFixed(2)).join(" ") || "(none)");
`,
    resolveDir: ROOT, loader: "ts",
  },
  bundle: true, platform: "node", format: "cjs", outfile: join(ROOT, "dist", "probe-ring.cjs"),
});
spawnSync(process.execPath, [join(ROOT, "dist", "probe-ring.cjs")], { stdio: "inherit" });
