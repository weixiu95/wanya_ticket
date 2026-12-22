import { build } from "esbuild";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
const ROOT = process.cwd();
await build({
  stdin: {
    contents: `
import { readFileSync } from "node:fs";
import { decodePngRgba } from "./src/main/automation/play-badge";
import { loadButtonTemplates, resolveTemplateDir, debugTemplateMatch } from "./src/main/automation/template-match";
const img = decodePngRgba(readFileSync(process.argv[2]));
console.log(debugTemplateMatch(img, loadButtonTemplates(resolveTemplateDir()), "close"));
`,
    resolveDir: ROOT, loader: "ts",
  },
  bundle: true, platform: "node", format: "cjs", outfile: join(ROOT, "dist", "probe-tpl2.cjs"),
});
spawnSync(process.execPath, [join(ROOT, "dist", "probe-tpl2.cjs"), process.argv[2]], { stdio: "inherit" });
