import { ProviderConfig } from './base.js';
import { BaseWebChatAdapter } from './BaseWebChatAdapter.js';
import { YUANBAO_PROTOCOL } from '../network/protocols.js';

/**
 * 腾讯元宝（yuanbao.tencent.com）适配器。
 *
 * 核心架构结论（2026-08-27 真实登录 + 长文回复 CDP 抓包实测，capture-yuanbao-cdp）：
 *   - 正文通道是 HTTP SSE：POST https://yuanbao.tencent.com/api/chat/{conversationId}
 *     → text/event-stream，帧 data: {"type":"text","msg":"<token>"}，结束标记 data: [DONE]。
 *   - WebSocket（wss://wss.yuanbao.tencent.com/wss/connection）只做 auth-bind 鉴权 +
 *     ping 心跳 + project_update/directed 通知（"元宝已为您生成回答"），**不携带正文**。
 *   - 故无需新增 WS 采集层，复用现有 http-sse 层即可（YUANBAO_PROTOCOL）。
 *   - ⚠️ CP1252 双重编码：CDP response.body() 抓到的正文是 UTF-8 被当 Latin-1 读的乱码
 *     （"腾讯"→"è…¾è®¯"）。ResponseListener 已统一走 decodeBodyBuffer 自动还原（启发式，
 *     含 CJK 才采纳），中文对话可被正确还原；集成后需跑一次长文双轨复测确认零乱码。
 *
 * 选择器依据（2026-08-27 真实登录 + 长文实测）：
 *   - input：Quill 编辑器 div.ql-editor（contenteditable），placeholder="点击输入文字"。
 *   - send：实测 Enter 发送成功（probe 日志 Enter pressed），无需独立发送按钮。
 *   - stop：未专门抓取，留空 → 信号 B。
 *   - copy：实测找到 div.ToolbarCopy_icon__5Odjl aria="复制"，但父级是问题侧
 *           agent-chat__question-toolbar__copy-wrapper；AI 回复侧复制按钮需 hover AI 气泡
 *           复扫精确父级限定（暂用 [aria-label="复制"] 候选 + 注释标注待复扫）。
 *   - container：实测回复正文在 .hyc-content-md.hyc-content-md-done（+ .hyc-common-markdown、
 *                 .agent-chat__bubble--ai），完成态类名 hyc-content-md-done 可用于信号 B。
 */
const CONFIG: ProviderConfig = {
  name: 'yuanbao',
  homeUrl: 'https://yuanbao.tencent.com/',
  newChatUrl: 'https://yuanbao.tencent.com/',
  inputSelector: 'div.ql-editor',
  inputType: 'contenteditable',
  inputSelectorCandidates: [
    'div.ql-editor',
    '[contenteditable="true"]',
    'textarea',
  ],
  // Enter 发送（实测），不设 sendButtonSelector
  // 水合窗口：Quill 编辑器需等待初始化。
  // 默认路径（modelPin 未配置）无模型交互预热，openNewChat 之后编辑器有时 >2s 才就绪；
  // 发送自检会因「文本写入但消息未进入会话区」失败（selector=div.ql-editor）。
  // 提到 5000 恢复与旧探针模型交互相当的就绪余量（2026-09-02 实跑 RUN_FAILED 后定）。
  readyDelayMs: 5000,
  // 信号 A：留空 → 信号 B（hyc-content-md-done 容器静默判完成）
  stopButtonSelector: '',
  // 复制按钮：实测 aria="复制"，但需精确父级限定（问题侧/AI 侧同名），待 hover 复扫
  copyButtonSelector: '[aria-label="复制"]',
  // 回复容器（实测确认）：AI 回复的 markdown 正文块，done 后缀类名标记完成
  responseContainerSelector: '.hyc-content-md.hyc-content-md-done',
  loginUrl: 'https://yuanbao.tencent.com/',
  protocol: YUANBAO_PROTOCOL,
  // 模型/模式钉选（modelPin）已升级为「两级联动 + 前向兼容降级」通用方案（详见 BaseWebChatAdapter.pinModel）：
  //   - 元宝偏好（深度思考/专家模式）会被持久化进 storageState，登录态保存时若处非默认模式，
  //     之后每次 /run 都继承 → 慢且易超 120s 硬上限拿不到结果，故发送前钉回目标模式。
  //   - 两级联动：先切模型（portal 浮层点 Hy3 / HY4 preview），再切模式 radio。
  //   - 前向兼容兜底：目标模型/模式定位不到 → 保持当前、按默认发送，绝不抛错（不依赖硬编码命名）。
  //   - 出厂默认【不钉】：本处不写 modelPin，打开即输入发送；由 GUI 元宝项下拉手动 opt-in（见任务 #161）。
  //   仍建议本机 headed 跑一次 AIRUNTIME_DEBUG=1 确认标签命中、切换生效。
  // 网络层实测为 HTTP SSE（正文通道），decodeBodyBuffer 已统一还原 CP1252 乱码。
  // 真机双轨多样本（7 条：2 短 + 2 中 + 2 长 + 1 超长 1500 字）验证（yuanbao-primary-eval-report.md）：
  //   - `[](@replace=N)` 引用占位符经 postProcess.stripArtifactReferenceTokens 7/7 零残留；
  //   - 纯文字内容完整：剥离 markdown 格式标记后 net/sel 逐字符相等（差异仅 **粗体 / # 标题 格式）；
  //   - 长输出无新 artifact 透出：UI 层「相关视频」卡片不在 SSE 文本流 / DOM 选择器范围内。
  //   → 2026-08-29 翻 primary（Claude 基于真实 diff 审核通过）。
  captureMode: 'primary',
};

export class YuanbaoAdapter extends BaseWebChatAdapter {
  readonly name = CONFIG.name;
  readonly config = CONFIG;
}
