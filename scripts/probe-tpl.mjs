import { build } from "esbuild";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
const ROOT = process.cwd();
await build({
  stdin: {
    contents: `
import { readFileSync } from "node:fs";
import { decodePngRgba } from "./src/main/automation/play-badge";
import { loadButtonTemplates, matchButtonTemplates, resolveTemplateDir } from "./src/main/automation/template-match";
const img = decodePngRgba(readFileSync(process.argv[2]));
const dir = resolveTemplateDir();
const tpls = loadButtonTemplates(dir);
const m = matchButtonTemplates(img, tpls);
for (const k of Object.keys(m)) console.log(k, m[k] ? m[k].name + " " + m[k].score + " @" + m[k].x + "," + m[k].y : "(none)");
`,
    resolveDir: ROOT, loader: "ts",
  },
  bundle: true, platform: "node", format: "cjs", outfile: join(ROOT, "dist", "probe-tpl.cjs"),
});
spawnSync(process.execPath, [join(ROOT, "dist", "probe-tpl.cjs"), process.argv[2]], { stdio: "inherit" });
