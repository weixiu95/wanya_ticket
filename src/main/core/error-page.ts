/**
 * 界面加载失败兜底页。
 *
 * 场景：开发态 Vite 未启动、或生产态打包产物缺失时，
 * 窗口会停在白屏。小白用户看到白屏只会认为「程序坏了」，
 * 所以这里生成一个可读的错误页，明确告诉他们发生了什么、该怎么办。
 *
 * 实现方式：生成 HTML 字符串并以 data URL 加载。
 * 不额外引入静态文件，避免打包时遗漏资源。
 */

/** 转义 HTML 特殊字符，防止错误信息里的尖括号破坏页面结构 */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * 生成错误页的 data URL。
 * @param params.title 标题
 * @param params.detail 详细说明
 * @param params.hint 给用户的下一步建议
 */
export function buildErrorPageUrl(params: {
  title: string;
  detail: string;
  hint: string;
}): string {
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<style>
  html, body { height: 100%; margin: 0; }
  body {
    display: flex; align-items: center; justify-content: center;
    background: #f5f6f8; color: #1a1d23;
    font-family: "Microsoft YaHei UI", "Microsoft YaHei", sans-serif;
    font-size: 14px; line-height: 1.7;
  }
  .box {
    max-width: 520px; padding: 32px 36px;
    background: #fff; border: 1px solid #e2e6eb; border-radius: 14px;
    box-shadow: 0 4px 12px rgba(16,24,40,0.08);
  }
  h1 { font-size: 18px; margin: 0 0 16px; }
  .detail {
    font-family: Consolas, monospace; font-size: 12px;
    background: #f0f2f5; border-radius: 6px; padding: 12px;
    white-space: pre-wrap; word-break: break-all; margin: 0 0 16px;
  }
  .hint { color: #5a6270; margin: 0; }
</style>
</head>
<body>
  <div class="box">
    <h1>${escapeHtml(params.title)}</h1>
    <p class="detail">${escapeHtml(params.detail)}</p>
    <p class="hint">${escapeHtml(params.hint)}</p>
  </div>
</body>
</html>`;

  // 用 encodeURIComponent 保证中文与特殊字符都能正确传输
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}
