/**
 * 资源模块类型声明。
 *
 * TypeScript 原生不认识 .css / .jpg 等非代码文件，
 * 这里声明它们的导入类型，让 `import x from "./a.jpg"` 能通过类型检查。
 * 实际打包由 Vite 处理，运行时会得到真实的资源 URL 字符串。
 */

declare module "*.css" {
  /** 副作用导入：只需执行，无需导出值 */
  const content: string;
  export default content;
}

declare module "*.png" {
  const src: string;
  export default src;
}

declare module "*.jpg" {
  const src: string;
  export default src;
}

declare module "*.jpeg" {
  const src: string;
  export default src;
}

declare module "*.svg" {
  const src: string;
  export default src;
}
