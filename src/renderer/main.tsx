/**
 * 渲染层入口。
 * 只负责挂载根组件与全局错误兜底，不含任何业务逻辑。
 */

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./styles.css";

const container = document.getElementById("root");

if (!container) {
  // 理论上不会发生；若发生说明 index.html 被改动，直接抛错暴露问题
  throw new Error("未找到根节点 #root，界面无法挂载");
}

/**
 * 渲染层未捕获异常的兜底。
 * 只做控制台记录，避免一个组件报错导致整个界面白屏无提示。
 */
window.addEventListener("error", (event) => {
  // eslint-disable-next-line no-console
  console.error("[renderer] 未捕获错误", event.error ?? event.message);
});

window.addEventListener("unhandledrejection", (event) => {
  // eslint-disable-next-line no-console
  console.error("[renderer] 未处理的 Promise 拒绝", event.reason);
});

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
