/**
 * 上传发版产物到对象存储（Cloudflare R2 或腾讯云 COS，S3 兼容 API 原生实现）。
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 为什么用对象存储镜像：几十人规模下 118MB 的 exe 走 GitHub Release，
 * 国内实测直连 22s 零字节、gh-proxy 大文件断流——只有自建可达源才稳。
 * R2 出网流量免费但要绑卡；腾讯云 COS 微信实名即可、国内速度最快。
 * 两家都兼容 S3 SigV4，本脚本一套通吃。
 *
 * 环境变量（凭据只从环境读，绝不写进代码或提交仓库）：
 *   通用：
 *     S3_ACCESS_KEY / S3_SECRET_KEY   必填
 *     S3_STYLE      virtual|path      默认 virtual
 *     S3_PUBLIC_BASE                  公开访问前缀，用于打印直链
 *   Cloudflare R2：
 *     S3_ENDPOINT   <ACCOUNT_ID>.s3.auto.cloudflarestorage.com（style=path）
 *     S3_BUCKET     桶名，如 wanya
 *     S3_REGION     auto
 *   腾讯云 COS：
 *     S3_ENDPOINT   cos.ap-<城市>.myqcloud.com（style=virtual）
 *     S3_BUCKET     <桶名>-<APPID>，如 wanya-1250000000
 *     S3_REGION     ap-guangzhou（与桶一致）
 *     S3_PUBLIC_BASE https://<bucket>-<appid>.cos.<region>.myqcloud.com
 *
 * 兼容旧命名：R2_ACCOUNT_ID 等仍可用作 R2 快捷配置。
 *
 * 用法：
 *   node scripts/upload-r2.mjs --exe pkg-out4/wanyaAuto.exe --manifest update/latest.json
 *
 * 说明：118MB 用单次 PUT 足够（S3 单 PUT 上限 5GB），无需分片。
 * 上传成功后脚本会 HEAD 校验对象大小，防止「传了一半显示成功」。
 * ═══════════════════════════════════════════════════════════════════════════
 */

import { createHash, createHmac } from "node:crypto";
import { readFileSync, statSync, existsSync } from "node:fs";
import { resolve, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import https from "node:https";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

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

/* -------------------------------------------------------------------------- */
/*                              AWS SigV4 签名                                 */
/* -------------------------------------------------------------------------- */

/** RFC 3986 编码（S3 要求：空格 %20，不编码 / 保留路径分隔） */
function uriEncode(str) {
  return encodeURIComponent(str).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** HMAC-SHA256 */
function hmac(key, data) {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

/**
 * 生成 S3 请求的 SigV4 头。
 *
 * @returns 要附加到请求上的头对象（含 x-amz-content-sha256）
 */
function signRequest({ method, host, path, payloadHash, accessKey, secretKey, region }) {
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, ""); // YYYYMMDDTHHMMSSZ
  const dateStamp = amzDate.slice(0, 8);

  const headers = {
    host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
  };

  const signedHeaderKeys = Object.keys(headers).sort();
  const canonicalHeaders = signedHeaderKeys
    .map((k) => `${k}:${headers[k].trim()}\n`)
    .join("");

  // path 里若含查询串需拆开参与签名；本脚本只用纯路径
  const [canonicalUri, query = ""] = path.split("?");
  const canonicalRequest = [
    method,
    canonicalUri
      .split("/")
      .map((seg) => uriEncode(seg))
      .join("/"),
    query,
    canonicalHeaders,
    signedHeaderKeys.join(";"),
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    createHash("sha256").update(canonicalRequest).digest("hex"),
  ].join("\n");

  const kDate = hmac(`AWS4${secretKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, "s3");
  const kSigning = hmac(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign).digest("hex");

  headers.authorization =
    `AWS4-HMAC-SHA256 Credential=${accessKey}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaderKeys.join(";")}, Signature=${signature}`;
  return headers;
}

/* -------------------------------------------------------------------------- */
/*                              最小 S3 客户端                                 */
/* -------------------------------------------------------------------------- */

/** 发起一次签名请求，返回 { status, headers }（响应体排空） */
function s3Request(cfg, method, key, body) {
  return new Promise((resolvePromise, reject) => {
    const encodedKey = key.split("/").map(uriEncode).join("/");
    // virtual 风格（COS/R2 均可）：host 含桶名，path 只有 key；
    // path 风格：host 是端点，path 前缀 /bucket/key。
    const host = cfg.style === "virtual" ? `${cfg.bucket}.${cfg.endpoint}` : cfg.endpoint;
    const path = cfg.style === "virtual" ? `/${encodedKey}` : `/${cfg.bucket}/${encodedKey}`;
    const payloadHash = body
      ? createHash("sha256").update(body).digest("hex")
      : createHash("sha256").update("").digest("hex");

    const headers = signRequest({
      method,
      host,
      path,
      payloadHash,
      accessKey: cfg.accessKey,
      secretKey: cfg.secretKey,
      region: cfg.region,
    });
    if (body) {
      headers["content-length"] = String(body.length);
      headers["content-type"] = "application/octet-stream";
    }

    const req = https.request({ host, path, method, headers, timeout: 300_000 }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () =>
        resolvePromise({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }),
      );
    });
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("请求超时"));
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

/* -------------------------------------------------------------------------- */
/*                                    主流程                                   */
/* -------------------------------------------------------------------------- */

async function main() {
  const args = parseArgs(process.argv.slice(2));

  /**
   * 配置解析：优先读通用 S3_* 变量；未设置时回落 R2_* 旧命名并自动
   * 拼出 R2 端点（accountId → <id>.s3.auto.cloudflarestorage.com，path 风格）。
   */
  const r2AccountId = process.env.R2_ACCOUNT_ID || "";
  const cfg = {
    accessKey: process.env.S3_ACCESS_KEY || process.env.R2_ACCESS_KEY_ID || "",
    secretKey: process.env.S3_SECRET_KEY || process.env.R2_SECRET_ACCESS_KEY || "",
    bucket: process.env.S3_BUCKET || process.env.R2_BUCKET || "wanya",
    region: process.env.S3_REGION || process.env.R2_REGION || "auto",
    endpoint: process.env.S3_ENDPOINT || (r2AccountId ? `${r2AccountId}.s3.auto.cloudflarestorage.com` : ""),
    style: process.env.S3_STYLE || (process.env.S3_ENDPOINT ? "virtual" : "path"),
    // 桶的公开访问前缀（R2 的 r2.dev 或 COS 的公开读域名），用于打印直链
    publicBase: process.env.S3_PUBLIC_BASE || process.env.R2_PUBLIC_BASE || "",
  };
  const missing = [];
  if (!cfg.accessKey) missing.push("S3_ACCESS_KEY");
  if (!cfg.secretKey) missing.push("S3_SECRET_KEY");
  if (!cfg.endpoint) missing.push("S3_ENDPOINT（或 R2_ACCOUNT_ID）");
  if (missing.length > 0) {
    console.error(`[FAIL] 缺少环境变量：${missing.join(", ")}`);
    console.error("       见本文件头部注释的 R2 / 腾讯云 COS 两套配置示例。");
    process.exit(1);
  }

  const exePath = resolve(projectRoot, typeof args.exe === "string" ? args.exe : "pkg-out3/wanyaAuto.exe");
  const manifestPath = resolve(projectRoot, typeof args.manifest === "string" ? args.manifest : "update/latest.json");
  if (!existsSync(exePath)) {
    console.error(`[FAIL] 找不到 exe：${exePath}`);
    process.exit(1);
  }
  if (!existsSync(manifestPath)) {
    console.error(`[FAIL] 找不到清单：${manifestPath}（先跑 npm run manifest）`);
    process.exit(1);
  }

  // 对象键带版本目录，历史版本可共存、可回滚
  const version = JSON.parse(readFileSync(manifestPath, "utf8")).version;
  const exeKey = `releases/${version}/${basename(exePath)}`;
  const manifestKey = "update/latest.json";

  /* ---- 1. 上传 exe ---- */
  const exeBuf = readFileSync(exePath);
  console.log(`[INFO] 上传 exe（${(exeBuf.length / 1024 / 1024).toFixed(1)} MB）→ ${cfg.bucket}/${exeKey}`);
  const t0 = Date.now();
  const putExe = await s3Request(cfg, "PUT", exeKey, exeBuf);
  if (putExe.status !== 200) {
    console.error(`[FAIL] exe 上传失败 HTTP ${putExe.status}`);
    console.error(putExe.body.toString("utf8").slice(0, 500));
    process.exit(1);
  }
  console.log(`[OK] exe 上传完成，用时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);

  /* ---- 2. HEAD 复核对象大小 ---- */
  const head = await s3Request(cfg, "HEAD", exeKey, null);
  const remoteSize = Number(head.headers["content-length"] ?? 0);
  if (head.status !== 200 || remoteSize !== statSync(exePath).size) {
    console.error(`[FAIL] 远端对象校验不符：status=${head.status} size=${remoteSize} 期望=${statSync(exePath).size}`);
    process.exit(1);
  }
  console.log(`[OK] 远端大小核对一致（${remoteSize} 字节）`);

  /* ---- 3. 上传清单（放最后：exe 就绪前清单不生效） ---- */
  const manifestBuf = readFileSync(manifestPath);
  const putManifest = await s3Request(cfg, "PUT", manifestKey, manifestBuf);
  if (putManifest.status !== 200) {
    console.error(`[FAIL] 清单上传失败 HTTP ${putManifest.status}`);
    process.exit(1);
  }
  console.log(`[OK] 清单已上传 → ${cfg.bucket}/${manifestKey}`);

  console.log("");
  console.log(`[DONE] 对象存储发布完成：v${version}`);
  if (cfg.publicBase) {
    console.log(`       exe 直链：${cfg.publicBase.replace(/\/$/, "")}/${exeKey}`);
    console.log(`       清单直链：${cfg.publicBase.replace(/\/$/, "")}/${manifestKey}`);
  } else {
    console.log("       （设置 S3_PUBLIC_BASE 后可打印直链预览）");
  }
}

main().catch((error) => {
  console.error("[FAIL]", error instanceof Error ? error.message : error);
  process.exit(1);
});
