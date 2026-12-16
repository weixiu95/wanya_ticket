import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { resolve } from "node:path";

/**
 * 渲染层（界面）构建配置。
 *
 * 端口策略：首选 1317，被占用时回退到 1217。
 * 实际端口由 scripts/dev.mjs 探测后通过环境变量 WANYA_DEV_PORT 传入——
 * 这样「探测」与「配置」只有一份真相来源，不会出现
 * dev.mjs 用 1217 而 Vite 仍去抢 1317 的错位。
 *
 * base 使用 "./" 是为了让打包后的相对路径资源在 file:// 协议下正常解析。
 */
const rootDir = import.meta.dirname;

/** 由 dev.mjs 探测后注入；单独跑 vite 时回落到首选端口 */
const devPort = Number(process.env.WANYA_DEV_PORT) || 1317;

export default defineConfig({
  root: resolve(rootDir, "src/renderer"),
  base: "./",
  plugins: [react()],
  build: {
    // 输出目录相对项目根，保持与主进程产物并列，便于 electron-builder 打包
    outDir: resolve(rootDir, "dist/renderer"),
    emptyOutDir: true,
    sourcemap: false,
    target: "chrome120",
    rollupOptions: {
      input: resolve(rootDir, "src/renderer/index.html"),
    },
  },
  server: {
    port: devPort,
    // strictPort 保持 false：万一探测后仍被抢占，让 Vite 自行顺延而不是直接崩，
    // 实际监听端口会打印在日志里，便于排查
    strictPort: false,
  },
});
