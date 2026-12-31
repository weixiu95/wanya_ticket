/**
 * 已连接手机的规格。
 *
 * 外层配置页已经写了「手机连接状态」和连接徽标，这里只放几行规格。
 * 机型用销售名称（如「荣耀Magic9」），不展示出厂代号、序列号和前台包名。
 */

import type { DeviceInfo, VendorKey } from "../../shared/types";

/** 厂商枚举对应的中文称呼，用于手机没提供销售名称时的标题 */
const VENDOR_LABEL: Record<VendorKey, string> = {
  xiaomi: "小米",
  huawei: "华为",
  oppo: "OPPO",
  vivo: "vivo",
  samsung: "三星",
  honor: "荣耀",
  oneplus: "一加",
  realme: "realme",
  meizu: "魅族",
  emulator: "MuMu 模拟器",
  other: "",
};

interface DeviceCardProps {
  /** 设备信息 */
  device: DeviceInfo;
  /** 是否正在执行操作 */
  busy: boolean;
  /** 重启连接服务 */
  onRestartAdb: () => void;
}

/** 把分辨率与密度合成易读文案 */
function formatScreen(device: DeviceInfo): string {
  if (!device.spec) {
    return "—";
  }
  const { width, height, density } = device.spec;
  return `${width} × ${height} (${density} dpi)`;
}

/**
 * 给人看的手机名称。
 * 优先用系统里的销售名称；没有时用厂商中文名，不拿机型代号充数。
 */
function phoneTitle(device: DeviceInfo): string | null {
  // 模拟器：主名用模拟器品牌（MuMu 指纹命中时就是「MuMu 模拟器」），
  // 后面附上当前设置里选的伪装机型，方便对照 MuMu「手机型号」设置排查问题。
  if (device.spec?.isEmulator) {
    const name = device.spec.emulatorName || "MuMu 模拟器";
    const model = device.spec.model?.trim() ?? "";
    return model ? `${name}（${model}）` : name;
  }
  const marketName = device.spec?.marketName?.trim() ?? "";
  if (marketName) {
    return marketName;
  }
  const vendor = device.spec?.vendor;
  if (vendor && vendor !== "other") {
    return `${VENDOR_LABEL[vendor]}手机`;
  }
  const brand = device.spec?.brand?.trim() ?? "";
  return brand || null;
}

/** 一格规格：上为名称，下为内容，四格横排 */
function SpecTile({ label, value }: { label: string; value: string }): React.JSX.Element {
  return (
    <div className="spec-item">
      <p className="spec-label">{label}</p>
      <p className="spec-value">{value}</p>
    </div>
  );
}

/** 渲染已连接手机的规格。型号、系统、分辨率、厂商排成一排 */
export function DeviceCard({ device, busy, onRestartAdb }: DeviceCardProps): React.JSX.Element {
  const title = phoneTitle(device);
  const needsFix = device.state === "offline" || device.state === "unknown";

  if (!device.spec) {
    return (
      <p className="text-sm text-muted mb-0">
        {device.state === "unauthorized"
          ? "手机已连上但还没授权，请在手机上点「允许」后再刷新。"
          : "暂时读不到设备信息，请检查连接状态。"}
      </p>
    );
  }

  return (
    <div className="device-card">
      <div className="spec-grid">
        <SpecTile label="手机型号" value={title || "—"} />
        <SpecTile label="系统版本" value={`Android ${device.spec.androidVersion}`} />
        <SpecTile label="屏幕分辨率" value={formatScreen(device)} />
        <SpecTile
          label="厂商"
          value={
            device.spec.isEmulator
              ? device.spec.manufacturer
                ? `模拟器（伪装${device.spec.manufacturer}）`
                : "模拟器"
              : device.spec.manufacturer || "—"
          }
        />
      </div>
      {needsFix && (
        <button
          type="button"
          className="btn btn--secondary btn--sm"
          onClick={onRestartAdb}
          disabled={busy}
          style={{ marginTop: "var(--space-3)" }}
        >
          一键修复
        </button>
      )}
    </div>
  );
}
