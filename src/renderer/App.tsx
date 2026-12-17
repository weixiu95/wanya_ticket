/**
 * 根组件：页面路由与全局状态。
 *
 * 页面结构：
 * ┌ 顶部栏（品牌 + 文档 / 配置专区）
 * ├ 主内容（按 page 状态切换）
 * │   home       首页：大标题 + 圆形 App 图标
 * │   idolchamp  IdolChamp 专区：设备状态 + 任务运行
 * │   docs       使用文档
 * │   test-zone  配置专区（开发态完整 / 上线态极简）
 * └ 页脚（© 年份 Developed for weixiu）
 *
 * 为什么自己管路由而不用 react-router：
 * 本程序只有 4 个平级页面，没有 URL 需求、没有深层嵌套、没有前进后退。
 * 一个 useState 就够，装路由库反而多一层抽象和打包体积。
 */

import { useCallback, useEffect, useState } from "react";
import type { AppRuntimeInfo } from "../shared/types";
import bgUrl from "./assets/bg.jpg";
import bgBlurUrl from "./assets/bg-blur.jpg";
import type { AppEntry, PageKey } from "./app-entries";
import { TopBar } from "./components/TopBar";
import { Modal } from "./components/Modal";
import { UpdateDialog } from "./components/UpdateDialog";
import { useDiagnostics } from "./hooks/useDiagnostics";
import { useTaskRun } from "./hooks/useTaskRun";
import { useUpdate } from "./hooks/useUpdate";
import { DocsPage } from "./pages/DocsPage";
import { HomePage } from "./pages/HomePage";
import { IdolChampPage } from "./pages/IdolChampPage";
import { TestZonePage } from "./pages/TestZonePage";

/** 页脚水印。年份动态取当前年，避免跨年后还要改代码 */
function Footer(): React.JSX.Element {
  const year = new Date().getFullYear();
  return <footer className="page-footer">© {year} Developed for weixiu</footer>;
}

/** 根组件 */
export function App(): React.JSX.Element {
  const diagnostics = useDiagnostics();
  const task = useTaskRun();
  const update = useUpdate();
  const [appInfo, setAppInfo] = useState<AppRuntimeInfo | null>(null);
  const [page, setPage] = useState<PageKey>("home");

  /** 未完成 App 的提示弹窗 */
  const [pendingApp, setPendingApp] = useState<AppEntry | null>(null);

  // 环境信息只读一次
  useEffect(() => {
    let cancelled = false;
    void window.wanya
      .getAppInfo()
      .then((info) => {
        if (!cancelled) {
          setAppInfo(info);
        }
      })
      .catch((err: unknown) => {
        // 环境信息读取失败不影响主流程
        // eslint-disable-next-line no-console
        console.error("[renderer] 读取环境信息失败", err);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  /**
   * 点击首页的 App 图标。
   * 已开发的直接进入专区；未开发的弹提示，而不是禁用按钮——
   * 禁用会让人以为是坏了，弹窗能明确传达「以后会有」。
   */
  const handleOpenApp = useCallback((entry: AppEntry) => {
    if (!entry.ready || !entry.page) {
      setPendingApp(entry);
      return;
    }
    setPage(entry.page);
  }, []);

  /** 页面切换时滚回顶部，符合「进入新页面」的预期 */
  const navigate = useCallback((next: PageKey) => {
    setPage(next);
    // 主滚动容器在 .main-scroll，切换后回到顶部
    requestAnimationFrame(() => {
      document.querySelector(".main-scroll")?.scrollTo({ top: 0 });
    });
  }, []);

  return (
    <div className="app-shell">
      {/*
       * 背景照片层。
       *
       * 为什么用内联 backgroundImage 而不是 CSS 变量：
       * 变量写法在某些渲染路径下取不到值（实测构建后画面不显示），
       * 内联属性是最直接可靠的方式，且打包时 Vite 会自动处理资源路径。
       */}
      <div
        className="app-shell-photo"
        style={{
          backgroundImage: `url(${bgUrl})`,
          ["--bg-blur-image" as string]: `url(${bgBlurUrl})`,
        }}
        aria-hidden="true"
      />

      <TopBar currentPage={page} onNavigate={navigate} />

      <main className="main-scroll">
        {page === "home" && <HomePage onOpenApp={handleOpenApp} />}

        {page === "idolchamp" && (
          <IdolChampPage
            report={diagnostics.report}
            task={task}
            onBack={() => navigate("home")}
            onOpenTestZone={() => navigate("test-zone")}
          />
        )}

        {page === "docs" && (
          <DocsPage report={diagnostics.report} onBack={() => navigate("home")} />
        )}

        {page === "test-zone" && (
          <TestZonePage
            diagnostics={diagnostics}
            appInfo={appInfo}
            update={update}
            onBack={() => navigate("home")}
          />
        )}
      </main>

      <Footer />

      {/* 未开发 App 的提示 */}
      <Modal
        open={pendingApp !== null}
        icon="✨"
        title="开发中，敬请期待"
        description={
          pendingApp
            ? `${pendingApp.name} 专区正在开发中。目前可以使用 IdolChamp 专区。`
            : undefined
        }
        onClose={() => setPendingApp(null)}
      />

      {/*
       * 强制更新弹窗。
       *
       * 挂在最外层而不是某个页面内部：更新必须无视当前页面，
       * 无论用户停在首页、专区还是文档页，只要有新版就必须拦住。
       */}
      <UpdateDialog
        state={update.state}
        open={update.blocking}
        onDownload={() => void update.startDownload()}
        onQuit={() => void update.quit()}
        onOpenFallback={() => void update.openFallback()}
      />
    </div>
  );
}
