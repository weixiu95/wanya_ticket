/**
 * 模拟器适配的纯逻辑测试（2026-12-31，MuMu 12 实测数据驱动）。
 *
 * 覆盖三块：
 * 1. detectEmulatorName —— MuMu 指纹优先级（nemu 服务 / qemu / 端口兜底 / 真机不误判）；
 * 2. normalizeAndroidId —— 脏输出清洗；
 * 3. dedupeDevices —— 同一模拟器的 emulator-5554 与 TCP 双通道合并。
 */

import assert from "node:assert/strict";
import { createSuite } from "./helpers/assert";
import { detectEmulatorName, normalizeAndroidId } from "../src/main/device/adb";
import { dedupeDevices } from "../src/main/device/diagnostics";
import type { DeviceInfo } from "../src/shared/types";

const suite = createSuite("emulator-device.test.ts");
const { test } = suite;

/* ------------------------------ detectEmulatorName ------------------------------ */

test("MuMu 12：qemu 被清空，但 nemu 服务在跑 → 认出 MuMu", () => {
  // 2026-12-31 实测：ro.kernel.qemu 为空，init.svc.nemu_sys_opt=running
  const name = detectEmulatorName("127.0.0.1:16384", {
    qemu: "",
    hardware: "missi",
    nemuSvc: "running",
  });
  assert.equal(name, "MuMu 模拟器");
});

test("serial 以 emulator- 开头直接判定为模拟器", () => {
  const name = detectEmulatorName("emulator-5554", {
    qemu: "",
    hardware: "Xiaomi",
    nemuSvc: "",
  });
  assert.equal(name, "安卓模拟器");
});

test("ro.kernel.qemu 非空（雷电/老模拟器）→ 模拟器", () => {
  const name = detectEmulatorName("127.0.0.1:5555", {
    qemu: "1",
    hardware: "goldfish",
    nemuSvc: "",
  });
  assert.equal(name, "安卓模拟器");
});

test("ro.hardware 含 ranchu/vbox → 模拟器", () => {
  assert.equal(
    detectEmulatorName("192.168.1.50:5555", { qemu: "", hardware: "ranchu", nemuSvc: "" }),
    "安卓模拟器",
  );
  assert.equal(
    detectEmulatorName("192.168.1.50:5555", { qemu: "", hardware: "vbox86", nemuSvc: "" }),
    "安卓模拟器",
  );
});

test("典型模拟器 TCP 端口且无其它指纹 → 兜底判模拟器", () => {
  assert.equal(
    detectEmulatorName("127.0.0.1:16384", { qemu: "", hardware: "missi", nemuSvc: "stopped" }),
    "安卓模拟器",
  );
  assert.equal(
    detectEmulatorName("127.0.0.1:7555", { qemu: "", hardware: "qcom", nemuSvc: "" }),
    "安卓模拟器",
  );
});

test("真机 USB serial + 真硬件名 → 不误判为模拟器", () => {
  // 荣耀 MLY-AN00 真机指纹
  const name = detectEmulatorName("ABJR026830000542", {
    qemu: "",
    hardware: "qcom",
    nemuSvc: "",
  });
  assert.equal(name, null);
});

test("真机走 adb tcpip 的非常规端口 → 不误判", () => {
  const name = detectEmulatorName("192.168.1.20:40889", {
    qemu: "",
    hardware: "mt6893",
    nemuSvc: "",
  });
  assert.equal(name, null);
});

/* ------------------------------ normalizeAndroidId ------------------------------ */

test("合法 android_id 归一为小写", () => {
  assert.equal(normalizeAndroidId("91D510619EA1434D\n"), "91d510619ea1434d");
});

test("shell 报错/空串不参与去重", () => {
  assert.equal(normalizeAndroidId("No secure settings found"), "");
  assert.equal(normalizeAndroidId(""), "");
  assert.equal(normalizeAndroidId("null"), "");
});

/* -------------------------------- dedupeDevices -------------------------------- */

function device(serial: string, androidId: string): DeviceInfo {
  return {
    serial,
    state: "device",
    spec: {
      width: 1080,
      height: 2400,
      density: 440,
      androidVersion: "15",
      sdk: 35,
      manufacturer: "Xiaomi",
      brand: "Xiaomi",
      model: "2211133C",
      marketName: "",
      vendor: "emulator",
      isEmulator: true,
      emulatorName: "MuMu 模拟器",
      androidId,
    },
    foregroundPackage: "com.nwz.ichampclient",
    firstSeenAt: 0,
    lastSeenAt: 0,
  };
}

test("同一 android_id 的双通道合并，保留 emulator- 控制台通道", () => {
  const merged = dedupeDevices([
    device("127.0.0.1:16384", "91d510619ea1434d"),
    device("emulator-5554", "91d510619ea1434d"),
  ]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].serial, "emulator-5554");
});

test("不同 android_id（真机 + 模拟器）都保留", () => {
  const merged = dedupeDevices([
    device("emulator-5554", "91d510619ea1434d"),
    device("ABJR026830000542", "ffffffff12345678"),
  ]);
  assert.equal(merged.length, 2);
});

test("读不到 android_id 的设备不参与去重", () => {
  const noSpec: DeviceInfo = { ...device("ABC123", ""), spec: null };
  const merged = dedupeDevices([device("emulator-5554", "91d510619ea1434d"), noSpec]);
  assert.equal(merged.length, 2);
});

suite.run();
