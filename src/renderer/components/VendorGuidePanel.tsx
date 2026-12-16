/**
 * 厂商设置引导组件。
 *
 * 这是小白用户最容易卡住的环节：不同品牌手机需要打开不同的隐藏开关，
 * 少开一个就会出现「程序连上了但点击没反应」。
 * 因此这里按机型给出针对性的分步引导，并把最容易漏的那一条单独高亮。
 */

import { useEffect, useState } from "react";
import type { VendorGuide, VendorKey } from "../../shared/types";

/** 厂商展示名，用于下拉选择 */
const VENDOR_OPTIONS: Array<{ value: VendorKey; label: string }> = [
  { value: "xiaomi", label: "小米 / 红米 / POCO" },
  { value: "huawei", label: "华为" },
  { value: "honor", label: "荣耀" },
  { value: "oppo", label: "OPPO" },
  { value: "vivo", label: "vivo / iQOO" },
  { value: "samsung", label: "三星" },
  { value: "oneplus", label: "一加" },
  { value: "realme", label: "realme" },
  { value: "meizu", label: "魅族" },
  { value: "other", label: "其它机型" },
];

interface VendorGuideProps {
  /** 自动识别出的厂商，来自设备信息 */
  detectedVendor: VendorKey | null;
}

/** 渲染分步引导 */
export function VendorGuidePanel({ detectedVendor }: VendorGuideProps): React.JSX.Element {
  // 默认用自动识别的厂商；用户也可以手动切换，因为识别可能不准
  const [vendor, setVendor] = useState<VendorKey>(detectedVendor ?? "other");
  const [guide, setGuide] = useState<VendorGuide | null>(null);
  const [error, setError] = useState<string | null>(null);

  // 设备识别结果变化时同步到选择器，避免用户看到的与识别的不一致
  useEffect(() => {
    if (detectedVendor) {
      setVendor(detectedVendor);
    }
  }, [detectedVendor]);

  // 厂商变化时重新拉取引导内容
  useEffect(() => {
    let cancelled = false;

    const load = async (): Promise<void> => {
      try {
        const next = await window.wanya.device.getVendorGuide(vendor);
        if (!cancelled) {
          setGuide(next);
          setError(null);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      }
    };

    void load();

    // 组件卸载或快速切换厂商时，丢弃上一次的结果，防止内容错位
    return () => {
      cancelled = true;
    };
  }, [vendor]);

  return (
    <div className="card">
      <div className="card-header">
        <h3 className="card-title">按机型设置（照着做就行）</h3>
        <select
          className="btn btn--secondary btn--sm"
          value={vendor}
          onChange={(event) => setVendor(event.target.value as VendorKey)}
          aria-label="选择手机品牌"
        >
          {VENDOR_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </div>

      <div className="card-body">
        {error && <p className="text-sm" style={{ color: "var(--color-danger)" }}>{error}</p>}

        {guide && (
          <>
            {/* 高亮该品牌最容易漏掉的那一项，这是降低求助率的关键 */}
            <p className="tricky-point selectable">
              <strong>最容易卡住的地方：</strong>
              {guide.trickyPoint}
            </p>

            <ol className="step-list">
              {guide.steps.map((step, index) => (
                <li className="step-item" key={`${guide.vendor}-${index}`}>
                  <p className="step-title">{step.title}</p>
                  <p className="step-detail selectable">{step.detail}</p>
                  {step.tip && <p className="step-tip selectable">提示：{step.tip}</p>}
                </li>
              ))}
            </ol>
          </>
        )}

        {!guide && !error && <p className="text-sm text-muted mb-0">正在加载引导…</p>}
      </div>
    </div>
  );
}
