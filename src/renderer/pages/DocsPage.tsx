/**
 * 文档页。
 *
 * ══ 职责（按用户要求收拢）══
 *
 * 用户明确指出：文档专区是「专门用来教用户如何操作」的地方。
 * 因此除了静态说明，这里也承载「按机型设置引导」——
 * 不同品牌手机要打开的隐藏开关不同，这是小白最容易卡住的一步，
 * 放在教学页面比塞进操作页更符合使用场景。
 *
 * 内容按「从插线到跑起来」的实际顺序组织，
 * 而不是按功能罗列——用户需要的是操作步骤，不是功能清单。
 *
 * 为什么把文档做进程序而不是外链网页：
 * 用户遇到问题时，外部链接可能打不开（网络、域名失效），
 * 而内置文档永远可用，且不依赖网络。
 */

import type { DiagnosticReport } from "../../shared/types";
import { VendorGuidePanel } from "../components/VendorGuidePanel";

interface DocsPageProps {
  /** 诊断报告，用于自动识别手机品牌 */
  report: DiagnosticReport | null;
  /** 返回上一页 */
  onBack: () => void;
}

/** 一条操作步骤 */
interface Step {
  title: string;
  detail: string;
}

/** 各章节内容。集中定义便于后续增补，也让 JSX 保持清爽 */
const SECTIONS: Array<{ heading: string; intro?: string; steps?: Step[]; list?: string[] }> = [
  {
    heading: "初次使用，需进行一次通信配置",
    intro:
      "程序需要通过数据线与手机通信。只需做一次，下次即可快速连接。",
    steps: [
      {
        title: "打开手机的开发者选项",
        detail:
          "进入「设置 → 关于手机」，连续点击「版本号」7 次，直到提示「您已处于开发者模式」。部分机型在「设置 → 我的设备 → 全部参数」里。",
      },
      {
        title: "开启 USB 调试",
        detail: "进入「设置 → 系统 → 开发者选项」，打开「USB 调试」。",
      },
      {
        title: "插上数据线并授权",
        detail:
          "用数据线连接电脑。手机弹出「允许 USB 调试吗？」时，勾选「一律允许」再点「允许」。",
      },
      {
        title: "确认 USB 模式",
        detail:
          "如果没弹窗，把手机的 USB 模式从「仅充电」改成「传输文件 / MTP」，然后重新插线。",
      },
    ],
  },
  {
    heading: "部分机型需要额外设置",
    intro:
      "小米、OPPO、vivo 等品牌有额外的安全开关。需要自行检查一下。",
    list: [
      "小米 / 红米：开发者选项里额外打开「USB 调试（安全设置）」，需要登录小米账号",
      "OPPO / realme：打开「USB 安装」，关闭「禁止权限监控」",
      "vivo / iQOO：打开「USB 调试（安全设置）」，需要登录 vivo 账号",
      "华为 / 荣耀：插线时允许「HiSuite 连接」",
    ],
  },
  {
    heading: "配置大模型",
    intro:
      "这一步必须先做完，否则后面没法正常使用。自动化进行中时，程序会调用你配置的大模型判断该点哪里，此行为会消耗一定的 Token。密钥请自行填写。",
    steps: [
      {
        title: "打开配置专区",
        detail: "点窗口右上角的「配置专区」，找到「大模型配置」。",
      },
      {
        title: "选择服务商",
        detail:
          "选 DeepSeek、OpenAI 等时不用手填模型。选好后，服务商下面会写明正在调用的模型，例如 OpenAI 是 gpt-4o-mini。要换再打开高级设置。用自己的中转站时，选「自定义 / 第三方中转」。",
      },
      {
        title: "粘贴密钥",
        detail:
          "到服务商后台复制 API Key，粘贴进「密钥」。选了中转站的话，再点开「高级设置」，把接口地址和模型名称填成和后台一致。",
      },
      {
        title: "保存，再测试连通性",
        detail:
          "点「保存配置」。密钥框会变空，并显示「已保存，留空则沿用」，这是正常的，密钥已经存在本机，不会再显示出来。接着点「测试连通性」，出现「连接成功」后就可以使用了。",
      },
    ],
  },
  {
    heading: "开始使用",
    steps: [
      {
        title: "在手机上打开目标 App",
        detail:
          "例如：打开 IdolChamp 并确认已登录，让它停在首页，最好无任何弹窗。同时请确保手机上的 VPN / 加速器已连接。优先建议选择韩国、新加坡、香港、日本节点，因为主要给这四类的广告做了规则适配。",
      },
      {
        title: "回到程序，进入对应专区",
        detail: "在首页点击对应的 App 圆形图标，进入该 App 的操作界面。",
      },
      {
        title: "设置运行次数，点「开始运行」",
        detail:
          "程序会自动完成设置的任务流程。你可以在进度区直观看到它当前在做什么。",
      },
      {
        title: "需要中止时点「停止」",
        detail: "程序会在当前动作结束后退出，并把界面还给手机。",
      },
      {
        title: "「注意须知」",
        detail: "程序是通过识别定位来操作，建议提前关闭微信或QQ这类需要频繁接收消息的软件，或者将微信或QQ等软件设置为静默通知模式，避免因为消息弹出遮盖按钮影响识别准确性。且将系统字体设置为系统默认字体或较为标准的字体再使用，切勿使用花哨或艺术字体，否则会影响识别准确性。并且将手机设置为USB调试状态或充电状态下禁止息屏或休眠，以免手机息屏中断程序运行。",
      }
    ],
  },
  {
    heading: "遇到问题怎么办",
    list: [
      "看不到手机：先确认数据线能传数据（有些线只能充电），再检查 USB 调试是否开启",
      "点击没反应：检查是否漏开了「USB 调试（安全设置）」这类品牌专属开关",
      "一直检测不到手机：回到配置专区，点「重新检测」",
      "其它异常：点顶部「配置专区」，那里可以查看日志、抓取手机画面、导出诊断信息",
    ],
  },
];

/** 渲染文档页 */
export function DocsPage({ report, onBack }: DocsPageProps): React.JSX.Element {
  // 自动识别手机品牌，用于机型引导的默认选中项
  const primaryDevice =
    report?.devices.find((item) => item.state === "device") ?? report?.devices[0] ?? null;
  const detectedVendor = primaryDevice?.spec?.vendor ?? null;                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           

  return (
    <div className="page page-enter">
      <div className="panel">
        <div className="panel-head">
          <button type="button" className="back-link" onClick={onBack}>
            <span aria-hidden="true">←</span>
            返回首页
          </button>
        </div>

        <div className="panel-body">
          <section className="panel-section">
            <h3 className="panel-section-title">
              <span>使用文档</span>
              <span className="badge badge--neutral">约 3 分钟读完</span>
            </h3>

            {SECTIONS.map((section, index) => (
              <section className="doc-section" key={section.heading}>
                <h4 className="doc-heading">
                  <span className="doc-heading-num" aria-hidden="true">
                    {index + 1}
                  </span>
                  {section.heading}
                </h4>

                {section.intro && <p className="doc-text">{section.intro}</p>}

                {section.steps && (
                  <ol className="step-list">
                    {section.steps.map((step) => (
                      <li className="step-item" key={step.title}>
                        <p className="step-title">{step.title}</p>
                        <p className="step-detail selectable">{step.detail}</p>
                      </li>
                    ))}
                  </ol>
                )}

                {section.list && (
                  <ul className="doc-list selectable">
                    {section.list.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                )}
              </section>
            ))}
          </section>

          {/**
           * 机型设置引导。
           *
           * 放在文档页而不是配置页：它属于「第一次怎么配置」的教学内容，
           * 配好一次就不用再动。配置页只显示当前环境的真实问题，
           * 不重复这类通用教程（用户已明确指出重复问题）。
           */}
          <VendorGuidePanel detectedVendor={detectedVendor} />
        </div>
      </div>
    </div>
  );
}
