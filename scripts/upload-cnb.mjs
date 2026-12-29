/**
 * 上传发版产物到 CNB Release 附件（exe 大文件国内主源）。
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 为什么是 CNB：腾讯云 COS 外网下行按量计费产生欠费、桶已删（2026-12）；
 * GitHub Release 国内直连大文件不稳。CNB（cnb.cool）下载流量免费，
 * Release 附件支持匿名直链 GET，实测国内速度可观。
 *
 * CNB Release API 链路（v1.0.15 发布时逐步验证过）：
 *   1. GET  /-{slug}/-/releases                     列出（找 tag 是否已存在）
 *   2. POST /-{slug}/-/releases                     {tag_name,name,target_commitish,prerelease,notes}
 *      —— target_commitish 必填，否则 errcode 2000001；重复 tag 返回 409 conflict
 *   3. POST /-/releases/{id}/asset-upload-url       {asset_name,size}
 *      —— 字段是 snake_case，size 必须为正整数；返回 upload_url + verify_url
 *   4. PUT  upload_url（--upload-file 传文件本体）
 *   5. POST verify_url                              确认附件生效
 *
 * 附件最终匿名直链：
 *   https://cnb.cool/{repo}/-/releases/download/{tag}/{assetName}
 *
 * 为什么走 curl 而不是 node:https：沙箱环境会劫持 node 原生 TLS 连接
 * （对 api.cnb.cool 一律返回 404 errcode 5），curl 则完全正常——
 * v1.0.15 发布时实测复现，勿改回原生实现。
 *
 * 用法（凭据只从环境变量读，绝不写进代码或提交仓库）：
 *   CNB_TOKEN=xxx node scripts/upload-cnb.mjs \
 *     --file release-v15/wanyaAuto.exe --tag v1.0.15 --also-tag latest
 *
 * 发版惯例：exe 要同时挂 v1.0.15（精确版本）与 latest（滚动别名）两个 tag，
 * 清单里的两条 URL 都指向它们，互为备份。
 * ═══════════════════════════════════════════════════════════════════════════
 */

import { execFileSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { resolve, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const API = "https://api.cnb.cool";
const REPO = process.env.CNB_REPO || "wanyauto.cloud/wanyaAuto";
const TOKEN = process.env.CNB_TOKEN;

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      args[key] = true;
    } else {
      args[key] = next;
      i += 1;
    }
  }
  return args;
}

/**
 * 调 CNB API（curl），返回解析后的 JSON。
 * api.cnb.cool 偶发返回 errcode 5（Resource not found）——2026-12-28 实测
 * 同一命令连续调用会时好时坏，是网关抖动不是资源缺失，必须重试。
 */
function cnbApi(method, url, body, attempts = 12) {
  let last = null;
  for (let i = 1; i <= attempts; i += 1) {
    const argv = [
      "-s", "-m", "60", "-X", method,
      "-H", `Authorization: Bearer ${TOKEN}`,
      "-H", "Accept: application/json",
    ];
    if (body !== undefined) {
      argv.push("-H", "Content-Type: application/json", "-d", JSON.stringify(body));
    }
    argv.push(url);
    const out = execFileSync("curl", argv, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    let parsed;
    try {
      parsed = JSON.parse(out);
    } catch {
      throw new Error(`CNB 返回非 JSON (${url}): ${out.slice(0, 200)}`);
    }
    // 网关抖动的 404/500：退避后重试
    if (parsed && (parsed.errcode === 5 || parsed.errcode === 500) && i < attempts) {
      console.log(`[CNB] ${method} ${url.slice(-40)} 返回 errcode ${parsed.errcode}，第 ${i} 次重试…`);
      // 同步退避（setTimeout 不阻塞，必须忙等或 Atomics.wait）；
      // 抖动是波次的，坏窗口可达数十秒，退避要够长
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000 * i);
      last = parsed;
      continue;
    }
    last = parsed;
    return parsed;
  }
  return last;
}

/** 查询或创建指定 tag 的 Release，返回 release id（CNB 的 id 是字符串，勿转数字） */
function ensureRelease(tag, notes) {
  const list = cnbApi("GET", `${API}/${REPO}/-/releases`);
  const releases = Array.isArray(list) ? list : list?.items ?? [];
  const hit = releases.find((r) => (r.tag_name ?? r.tagName) === tag);
  if (hit) {
    console.log(`[CNB] Release ${tag} 已存在 id=${hit.id}`);
    return hit.id;
  }
  const created = cnbApi("POST", `${API}/${REPO}/-/releases`, {
    tag_name: tag,
    name: tag,
    target_commitish: "main",
    prerelease: false,
    notes,
  });
  const id = created?.id;
  if (!id && created?.errcode === 409) {
    // 并发/缓存下重复创建：重新列一次拿现成的
    const retry = cnbApi("GET", `${API}/${REPO}/-/releases`);
    const again = (Array.isArray(retry) ? retry : retry?.items ?? []).find(
      (r) => (r.tag_name ?? r.tagName) === tag,
    );
    if (again) {
      console.log(`[CNB] Release ${tag} 已存在（409 后查到）id=${again.id}`);
      return again.id;
    }
  }
  if (!id) {
    throw new Error(`创建 Release ${tag} 失败: ${JSON.stringify(created).slice(0, 300)}`);
  }
  console.log(`[CNB] Release ${tag} 已创建 id=${id}`);
  return id;
}

/** 上传单个附件：asset-upload-url → PUT(curl --upload-file) → POST verify_url */
function uploadAsset(releaseId, filePath, assetName) {
  const size = statSync(filePath).size;
  const up = cnbApi("POST", `${API}/${REPO}/-/releases/${releaseId}/asset-upload-url`, {
    asset_name: assetName,
    size,
  });
  if (!up.upload_url || !up.verify_url) {
    throw new Error(`申请上传 URL 失败: ${JSON.stringify(up).slice(0, 300)}`);
  }
  console.log(`[CNB] 开始上传 ${assetName} (${(size / 1048576).toFixed(1)} MB)…`);
  const put = execFileSync(
    "curl",
    [
      "-s", "-m", "1800", "-X", "PUT",
      "-H", "Content-Type: application/octet-stream",
      "--upload-file", filePath,
      "-w", "%{http_code}",
      up.upload_url,
    ],
    { encoding: "utf8" },
  );
  if (!/^2\d\d$/.test(put.trim())) {
    throw new Error(`PUT 上传失败: http=${put.trim()}`);
  }
  const conf = execFileSync(
    "curl",
    [
      "-s", "-m", "60", "-X", "POST",
      "-H", `Authorization: Bearer ${TOKEN}`,
      "-H", "Accept: application/json",
      "-w", "%{http_code}",
      up.verify_url,
    ],
    { encoding: "utf8" },
  );
  if (!/^2\d\d$/.test(conf.slice(-3))) {
    throw new Error(`确认附件失败: ${conf.slice(0, 200)}`);
  }
  console.log(`[CNB] confirmation OK (http ${conf.slice(-3)})`);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!TOKEN) {
    console.error("[FAIL] 请设置环境变量 CNB_TOKEN");
    process.exit(1);
  }
  const filePath = resolve(projectRoot, typeof args.file === "string" ? args.file : "release/wanyaAuto.exe");
  if (!existsSync(filePath)) {
    console.error(`[FAIL] 找不到文件：${filePath}`);
    process.exit(1);
  }
  const assetName = typeof args.asset === "string" ? args.asset : basename(filePath);
  const notes = typeof args.notes === "string" ? args.notes : "";
  const tags = [args.tag, args["also-tag"]].filter((t) => typeof t === "string");
  if (tags.length === 0) {
    console.error("[FAIL] 必须用 --tag 指定 Release 标签（如 v1.0.15），可用 --also-tag latest 双挂");
    process.exit(1);
  }
  for (const tag of tags) {
    const releaseId = ensureRelease(tag, notes);
    uploadAsset(releaseId, filePath, assetName);
    console.log(`[CNB] 完成 ${tag} → https://cnb.cool/${REPO}/-/releases/download/${tag}/${assetName}`);
  }
}

main();
