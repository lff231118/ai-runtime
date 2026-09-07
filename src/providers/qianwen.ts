import { ProviderConfig } from './base.js';
import { BaseWebChatAdapter } from './BaseWebChatAdapter.js';
import { QIANWEN_PROTOCOL } from '../network/protocols.js';
import type { Page } from 'playwright';

/**
 * 千问国内版（www.qianwen.com）适配器。
 *
 * ⚠️ 命名区分：本项目已有 qwen.ts 指向国际版 chat.qwen.ai（QWEN_PROTOCOL，endMarker=finished）。
 *   本文件是国内版 www.qianwen.com（chat2.qianwen.com），是完全不同的站点 + 协议，
 *   provider name 用 `qianwen` 与 `qwen` 并存，不冲突。
 *
 * 选择器依据（2026-08-27 真实登录 + 长文回复实测，capture-qianwen-sse / capture-qianwen-long）：
 *   - input：输入外壳 [data-chat-input-shell="true"]，内部是 Slate 编辑器 contenteditable。
 *            探针用「外壳 + contenteditable + textarea」首个命中 + keyboard.type 成功发送。
 *   - send：实测 [aria-label="发送消息"] 点击成功（probe 日志 clicked button aria=发送消息）。
 *   - stop：长文生成中未专门抓取，留空 → 走信号 B（容器 DOM 静默判完成）。
 *   - copy：⚠️ 未 hover 到复制按钮（千问复制项疑似 hover 才渲染，静态分析候选
 *           .qk-md-copy-icon / [data-icon-type="qwpcicon-copy"] 未实测验证）→ 暂留空。
 *           有 responseContainerSelector 即可走 DOM + turndown 兜底，属可用状态（同 gemini 先例）。
 *   - container：实测回复正文在 .qk-markdown.qk-markdown-complete（稳定类名，无 hash），
 *                层级 .markdown-pc-special-class → .qk-markdown.qk-markdown-react.qk-markdown-complete
 *                → .qk-md-paragraph → span.qk-md-text.complete。
 */
const CONFIG: ProviderConfig = {
  name: 'qianwen',
  homeUrl: 'https://www.qianwen.com/',
  newChatUrl: 'https://www.qianwen.com/',
  inputSelector: '[data-chat-input-shell="true"] [contenteditable="true"]',
  inputType: 'contenteditable',
  inputSelectorCandidates: [
    '[data-chat-input-shell="true"] [contenteditable="true"]',
    '[data-slate-editor="true"]',
    '[contenteditable="true"]',
    'textarea',
  ],
  // 实测发送按钮：aria-label 为「发送消息」
  sendButtonSelector: '[aria-label="发送消息"]',
  // React + Slate 水合窗口：输入框入 DOM 后还需等待 onChange 挂载，否则发出空消息
  readyDelayMs: 2000,
  // 信号 A：留空（复制按钮 hover 复扫时一并抓停止按钮再回填）→ 自动退化为信号 B
  stopButtonSelector: '',
  // 复制按钮：未 hover 到，暂空（待 inspect 复扫）；有容器可走 DOM+turndown 兜底
  copyButtonSelector: '',
  // 回复容器（实测确认）：assistant 回复的 markdown 正文块
  responseContainerSelector: '.qk-markdown.qk-markdown-complete',
  loginUrl: 'https://www.qianwen.com/',
  protocol: QIANWEN_PROTOCOL,
  // 网络层 SSE 干净（fetch 拦截零乱码）。真机双轨多样本（6 条）验证：
  //   纯文字内容完整（LCS diff 零正文丢失），差异仅 markdown 渲染（`---` vs `* * *`）、
  //   Word 文档卡片占位符 `[(doc_common_card_1)]`、CRLF/LF 换行格式。
  //   文档/图片附件 URL 不在网络文本中出现 → 属已知绕过坑（user 使用时避免触发）。
  //   → 2026-08-29 二次确认翻 primary（§14.1 记录了一日三变的完整决策链路）。
  // 模型/模式钉选（modelPin）：默认钉「快速」模式，避免继承 storageState 残留的「思考研究」慢速模式
  // （与元宝同源问题——元宝默认不钉、靠 GUI opt-in；千问此处直接默认钉快速，满足"默认模式像元宝那样=快速"的需求）。
  // 模型默认不钉（mp.model 缺省 → 跳过模型切换，仅钉模式）；如需默认钉某模型，在 CONFIG 加 model 字段即可。
  // 选择器逻辑见下方 QianwenAdapter.pinModel override；GUI 下拉（类比元宝 #161）后续与元宝统一建造。
  modelPin: { optionText: '快速' },
  captureMode: 'primary',
};

export class QianwenAdapter extends BaseWebChatAdapter {
  readonly name = CONFIG.name;
  readonly config = CONFIG;

  /**
   * 千问国内版模型/模式钉选（override 基类元宝定制版 pinModel）。
   * 依据《千问模型及模式切换结构报告》（2026-09-02 探针实跑，qianwen-web/4.3.8）：
   *   - 模型切换：顶部 DIV[aria-expanded]:has-text("Qwen") → role=dialog 面板 → div.group.bg-capsule:has-text(模型名)
   *   - 模式切换：底部胶囊 BUTTON:has-text("快速") → role=menu → div[role=menuitemcheckbox][data-state] 选目标
   * 与元宝根本差异：千问模式是 Radix menuitemcheckbox（data-state=checked），非 menuitemradio；
   *   且模型/模式为两套独立控件（非元宝"切模型→portal→模式radio"二级联动）。
   * 落盘口径复用基类 pinModelTrace/dbg/scanKeywordNodes，trace 格式与元宝对齐
   * （降级=保持当前模型/模式仍钉；切换结果=成功/降级）。
   * 出厂默认钉「快速」（CONFIG.modelPin = { optionText: '快速' }），避免继承 storageState 残留的慢速模式；
   * GUI 下拉（类比元宝 #161）后续与元宝统一建造，届时用户可改选。
   */
  protected async pinModel(page: Page): Promise<void> {
    const mp = this.config.modelPin;
    const optionText = mp?.optionText;
    if (!optionText) {
      this.pinModelTrace('modelPin 未配置 → 跳过(默认:打开即输入发送,不定义模型/模式)');
      return;
    }
    let degraded = false;
    let modelSwitched = false;
    // 函数级标记：模型段是否真的命中并展开过触发器面板（即"发生过点击动作"）。
    // 后置校验 M 用于区分"已点击但读回未变"与"未定位触发器→压根没点击"两种降级话术。
    let modelTriggerFound = false;
    const targetModel = mp?.model;

    // —— 模型钉选（可选）：顶部下拉面板选模型 ——
    // v6（2026-09-03 11:05 轮）：原模型触发器选择器依赖 `aria-expanded`（折叠态下该属性缺失/为 false
    //   → 候选 count=0 → 静默降级、模型不切；而【后置校验 M】却因持久化状态已含目标模型误报「生效=true」，
    //   形成与模式 v1 同源的「点击执行=成功」假象。改为【效果驱动候选链】：点候选 → 是否展开出
    //   div.group.bg-capsule 模型选项面板 → 采用，彻底不依赖 aria-expanded 折叠态。
    if (targetModel) {
      this.pinModelTrace(`千问.目标模型=${targetModel}`);
      const MODEL_TRIG_SELS = [
        'div[class*="cursor-pointer"]:has-text("Qwen")',
        'div[aria-expanded]:has-text("Qwen")',
        'div:has-text("Qwen")',
      ];
      let modelTrigger: ReturnType<Page['locator']> | null = null;
      let modelTrigSel = '';
      for (const sel of MODEL_TRIG_SELS) {
        const loc = page.locator(sel).first();
        const n = await loc.count().catch(() => 0);
        if (n === 0) { this.pinModelTrace(`千问.模型触发器候选 ${sel} count=0 跳过`); continue; }
        const box = await loc.boundingBox().catch(() => null);
        if (!box || box.width < 1 || box.height < 1) { this.pinModelTrace(`千问.模型触发器候选 ${sel} 跳过(不可见 rect=${box ? `${Math.round(box.width)}x${Math.round(box.height)}` : 'null'})`); continue; }
        await loc.click({ timeout: 5000 }).catch((e) => this.pinModelTrace(`千问.模型触发器候选 ${sel} 点击失败: ${String(e).split('\n')[0].slice(0, 100)}`));
        await page.waitForTimeout(600);
        const panel = await page.locator('div.group.bg-capsule').count().catch(() => 0);
        this.pinModelTrace(`千问.模型触发器候选 ${sel} 点击后bg-capsule=${panel}`);
        if (panel > 0) { modelTrigger = loc; modelTrigSel = sel; modelTriggerFound = true; break; }
        await page.keyboard.press('Escape').catch(() => {});
      }
      this.pinModelTrace(`千问.采用模型触发器选择器=${modelTrigSel || '(无候选能展开面板)'}`);
      if (modelTrigger) {
        const modelOpt = page.locator(`div.group.bg-capsule:has-text("${targetModel}")`).first();
        const moCount = await modelOpt.count().catch(() => 0);
        this.pinModelTrace(`千问.模型选项「${targetModel}」count=${moCount}`);
        if (moCount > 0) {
          await modelOpt.click({ timeout: 5000 }).catch((e) => this.pinModelTrace(`千问.点击模型选项失败: ${String(e).split('\n')[0].slice(0, 120)}`));
          this.pinModelTrace(`千问.模型「${targetModel}」已点击`);
        } else {
          degraded = true;
          this.pinModelTrace(`千问.未命中目标模型=${targetModel} → 前向兼容降级：保持当前模型`);
        }
        await page.waitForTimeout(400);
        await page.keyboard.press('Escape').catch(() => {});
      } else {
        degraded = true;
        this.pinModelTrace(`千问.未定位模型触发器 → 前向兼容降级：保持当前模型`);
      }
    } else {
      this.pinModelTrace('千问.未指定 model → 跳过模型切换，直接钉模式');
    }

    // —— 【后置校验 M】模型真切换读回（防「点击执行=成功」假象，与模式 A/B/C 同级）——
    if (targetModel) {
      await page.waitForTimeout(300);
      const MODEL_READ_SELS = [
        'div[class*="cursor-pointer"]:has-text("Qwen")',
        'div[aria-expanded]:has-text("Qwen")',
        'div:has-text("Qwen")',
      ];
      let actualModel = '';
      for (const sel of MODEL_READ_SELS) {
        const loc = page.locator(sel).first();
        const n = await loc.count().catch(() => 0);
        if (n === 0) continue;
        actualModel = await loc.innerText({ timeout: 3000 }).catch(() => '');
        if (actualModel.trim()) break;
      }
      modelSwitched = actualModel.includes(targetModel);
      this.pinModelTrace(`千问.后置校验M 实际模型=${actualModel.trim()} 期望=${targetModel} 生效=${modelSwitched}`);
      if (!modelSwitched) {
        degraded = true;
        // ⚠️ 文案如实反映真实动作（元宝 L659 同类教训）：modelTrigger 命中过=真点过选项；
        //   modelTrigger 为 null=三个候选都没展开面板、压根没发生点击。两句话术必须区分，
        //   否则日志会谎报"已执行点击"，掩盖"触发器根本没定位"这条真实路径。
        if (modelTriggerFound) {
          this.pinModelTrace(`千问.⚠️ 模型点击已执行但读回未含「${targetModel}」→ 前向兼容降级：保持当前模型`);
        } else {
          this.pinModelTrace(`千问.⚠️ 未定位模型触发器 → 未执行点击，读回未含「${targetModel}」→ 前向兼容降级：保持当前模型`);
        }
      }
    }

    // —— 模式钉选（optionText=快速/思考研究）：底部胶囊 → menu → menuitemcheckbox ——
    // ⚠️ v3 教训（2026-09-03 01:47 轮暴露）：触发器选择器 button:has-text("快速")【硬编码了当前模式名】。
    //   模式一旦切到「思考研究」，按钮文本随之改变 → 该选择器立即失配 →
    //   校验A 读空 + 校验B 连续两次 Timeout 5000ms —— 这些"失败"是【切换已生效的副作用】，而非切换失败。
    //   v4 改用【不依赖文本】的结构/属性候选链，并把最终采用的 trigSel 复用到后置校验（保证切换前后同一入口）。
    // ⚠️ v1 教训：switched 不得只表示「点击动作执行了」，必须有后置校验。
    // ⚠️ v2 教训：Radix menuitemcheckbox 只在菜单展开后存在 → 先展开再读，且显式超时（勿让 30s 默认兜底）。
    // ⚠️ v4 教训：候选链"按顺序取第一个命中"会选中【不可见的隐藏按钮】——
    //   button[aria-haspopup="menu"] 命中了 rect=238,392 0x24（宽 0）、文本为空、data-session-switch-target=
    //   "session-tools" 的会话工具按钮 → 点击必然 Timeout（01:58:26→01:58:31 5s）→ 菜单压根没开 → 全链路降级。
    //   v5 改为【效果驱动】：候选 → 可见性检查 → 点它 → 以"是否真展开出 menuitemcheckbox"为采用标准。
    const TRIG_SELS = [
      'button[class*="rounded-full"][class*="h-8"]', // 模式胶囊的 class 特征（诊断①：inline-flex/h-8/rounded-full）
      'button:has-text("快速")',
      'button:has-text("思考研究")',
      'button[aria-haspopup="menu"]',
      'button[aria-expanded]',
    ];
    let modeTrigger: ReturnType<Page['locator']> | null = null;
    let trigSel = '';
    for (const sel of TRIG_SELS) {
      const loc = page.locator(sel).first();
      const n = await loc.count().catch(() => 0);
      if (n === 0) {
        this.pinModelTrace(`诊断.触发器候选 ${sel} count=0 跳过`);
        continue;
      }
      // 可见性检查：v4 的隐藏按钮宽 0，必须排除
      const box = await loc.boundingBox().catch(() => null);
      if (!box || box.width < 1 || box.height < 1) {
        this.pinModelTrace(`诊断.触发器候选 ${sel} 跳过(不可见 rect=${box ? `${Math.round(box.width)}x${Math.round(box.height)}` : 'null'})`);
        continue;
      }
      // 效果验证：点它，看是否真的展开出含 menuitemcheckbox 的菜单
      await loc.click({ timeout: 5000 }).catch((e) => this.pinModelTrace(`诊断.触发器候选 ${sel} 点击失败: ${String(e).split('\n')[0].slice(0, 100)}`));
      await page.waitForTimeout(600);
      const opened = await page.locator('div[role="menuitemcheckbox"]').count().catch(() => 0);
      this.pinModelTrace(`诊断.触发器候选 ${sel} rect=${Math.round(box.width)}x${Math.round(box.height)} 点击后menuitemcheckbox=${opened}`);
      if (opened > 0) {
        modeTrigger = loc;
        trigSel = sel;
        break; // 菜单已展开 → 采用（保持展开，后续直接读）
      }
      await page.keyboard.press('Escape').catch(() => {});
    }
    this.pinModelTrace(`千问.采用触发器选择器=${trigSel || '(无候选能展开菜单)'}`);

    // 诊断①：触发器全属性 dump（供把选择器收敛到稳定属性）
    const trigAttrs = modeTrigger
      ? await modeTrigger
          .evaluate((el) => {
            const out: Record<string, string> = {};
            for (const a of Array.from(el.attributes)) out[a.name] = a.value.slice(0, 90);
            const r = (el as HTMLElement).getBoundingClientRect();
            out.__text = (el.textContent || '').trim().slice(0, 30);
            out.__rect = `${Math.round(r.x)},${Math.round(r.y)} ${Math.round(r.width)}x${Math.round(r.height)}`;
            return out;
          })
          .catch(() => null)
      : null;
    this.pinModelTrace(`诊断.触发器属性=${JSON.stringify(trigAttrs)}`);

    // 诊断①：页面上所有含「快速」的 button —— 确认触发器命中了谁（:has-text 是子串匹配，可能命中无关按钮）
    const btnDump = await page
      .evaluate(() => {
        const out: Array<{ cls: string; text: string; rect: string; vis: boolean }> = [];
        for (const b of Array.from(document.querySelectorAll('button'))) {
          const t = (b.textContent || '').trim();
          if (!t.includes('快速')) continue;
          const r = b.getBoundingClientRect();
          const cs = getComputedStyle(b);
          out.push({
            cls: (typeof b.className === 'string' ? b.className : '').slice(0, 70),
            text: t.slice(0, 30),
            rect: `${Math.round(r.x)},${Math.round(r.y)} ${Math.round(r.width)}x${Math.round(r.height)}`,
            vis: r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none',
          });
        }
        return out.slice(0, 8);
      })
      .catch(() => [] as Array<{ cls: string; text: string; rect: string; vis: boolean }>);
    this.pinModelTrace(`诊断.含快速的BUTTON=${JSON.stringify(btnDump)}`);

    let switched = false;
    if (modeTrigger) {
      // v5：候选验证阶段已点开菜单 → 仅当菜单被关掉时才补点一次（重复点会关闭已展开的菜单）
      const openedNow = await page.locator('div[role="menuitemcheckbox"]').count().catch(() => 0);
      if (openedNow === 0) {
        await modeTrigger.click({ timeout: 5000 }).catch((e) => this.pinModelTrace(`千问.点击模式触发器失败: ${String(e).split('\n')[0].slice(0, 120)}`));
        await page.waitForTimeout(600);
      } else {
        this.pinModelTrace(`千问.菜单已在候选验证阶段展开(menuitemcheckbox=${openedNow})，不再重复点击`);
      }

      // 诊断②：展开后所有 role=menu 及其选项详情（确认菜单真的开了、选项长什么样）
      const menuDump = await page
        .evaluate(() => {
          const menus = Array.from(document.querySelectorAll('[role="menu"]'));
          return menus
            .map((m) => {
              const r = m.getBoundingClientRect();
              const items = Array.from(m.querySelectorAll('[role="menuitemcheckbox"],[role="menuitem"],[role="menuitemradio"]')).map((i) => {
                const el = i as HTMLElement;
                const ir = el.getBoundingClientRect();
                return {
                  tag: el.tagName,
                  role: el.getAttribute('role') || '',
                  state: el.getAttribute('data-state') || '',
                  checked: el.getAttribute('aria-checked') || '',
                  text: (el.textContent || '').trim().slice(0, 30),
                  rect: `${Math.round(ir.x)},${Math.round(ir.y)} ${Math.round(ir.width)}x${Math.round(ir.height)}`,
                };
              });
              return { rect: `${Math.round(r.x)},${Math.round(r.y)} ${Math.round(r.width)}x${Math.round(r.height)}`, items };
            })
            .slice(0, 5);
        })
        .catch(
          () =>
            [] as Array<{
              rect: string;
              items: Array<{ tag: string; role: string; state: string; checked: string; text: string; rect: string }>;
            }>,
        );
      this.pinModelTrace(`诊断.展开后menus=${JSON.stringify(menuDump)}`);

      const currentMode = await page.locator('div[role="menuitemcheckbox"][data-state="checked"]').first().innerText({ timeout: 3000 }).catch(() => '');
      this.pinModelTrace(`千问.展开后当前选中模式=${currentMode.trim()}`);

      if (currentMode.includes(optionText)) {
        this.pinModelTrace(`千问.当前已是「${optionText}」→ 跳过`);
        switched = true;
        await page.keyboard.press('Escape').catch(() => {});
      } else {
        const modeOpt = page.locator(`div[role="menuitemcheckbox"]:has-text("${optionText}")`).first();
        const moCount = await modeOpt.count().catch(() => 0);
        this.pinModelTrace(`千问.模式选项「${optionText}」count=${moCount}`);
        if (moCount > 0) {
          // 诊断③：待点目标项详情（确认点到的是真 menuitemcheckbox，而非包裹容器；含禁用态用于判定"模型不支持该模式"）
          const optInfo = await modeOpt
            .evaluate((el) => {
              const r = (el as HTMLElement).getBoundingClientRect();
              return {
                tag: el.tagName,
                role: el.getAttribute('role') || '',
                state: el.getAttribute('data-state') || '',
                disabled: el.getAttribute('data-disabled') || el.getAttribute('aria-disabled') || '',
                cls: (typeof el.className === 'string' ? el.className : '').slice(0, 70),
                text: (el.textContent || '').trim().slice(0, 30),
                rect: `${Math.round(r.x)},${Math.round(r.y)} ${Math.round(r.width)}x${Math.round(r.height)}`,
              };
            })
            .catch(() => null);
          this.pinModelTrace(`诊断.待点目标项=${JSON.stringify(optInfo)}`);

          // 根因分支：目标模式在当前模型被禁用（如 Qwen3.7-Max/Flash 不支持 思考研究）→ 前向兼容降级，清晰落盘，不盲点
          if (optInfo && optInfo.disabled === 'true') {
            degraded = true;
            switched = false;
            this.pinModelTrace(`千问.⚠️ 目标模式「${optionText}」在当前模型被禁用(data-disabled=${optInfo.disabled}) → 前向兼容降级：保持当前模式`);
            await page.keyboard.press('Escape').catch(() => {});
          } else {
            await modeOpt.click({ timeout: 5000 }).catch((e) => this.pinModelTrace(`千问.点击模式选项失败: ${String(e).split('\n')[0].slice(0, 120)}`));
            await page.waitForTimeout(800);
            // 诊断④：点击后【立即】读目标项自身 data-state（不依赖"首个 checked"，避免 快速 在 DOM 靠前后误判）
            const targetStateAfterClick = await page
              .locator(`div[role="menuitemcheckbox"]:has-text("${optionText}")`)
              .first()
              .getAttribute('data-state')
              .catch(() => '');
            this.pinModelTrace(`千问.诊断④ 点击后目标项「${optionText}」data-state=${targetStateAfterClick}`);

            // 【后置校验 A】读触发器按钮文本 —— 不依赖重新展开，若按钮文本随模式变化则是最直接证据
            //   （v2 只有 B 一条路，而 B 的重新展开超时被空 catch 吞掉 → 误判"模式未变"，见 01:39:47→01:39:57 的 9.4s）
            const trigAfter = await page.locator(trigSel).first().innerText({ timeout: 3000 }).catch(() => '');
            this.pinModelTrace(`千问.后置校验A 触发器文本 点击后=${trigAfter.trim()} (选择器=${trigSel})`);

            // 【后置校验 B】重新展开菜单读回 checked 项（带重试，且失败要落盘，不再空 catch 吞掉）
            let verify = '';
            let targetStateReopen = '';
            for (let i = 0; i < 2 && !verify.trim(); i++) {
              await page.locator(trigSel)
                .first()
                .click({ timeout: 5000 })
                .catch((e) => this.pinModelTrace(`千问.后置校验展开失败(第${i + 1}次): ${String(e).split('\n')[0].slice(0, 120)}`));
              await page.waitForTimeout(600);
              verify = await page.locator('div[role="menuitemcheckbox"][data-state="checked"]').first().innerText({ timeout: 3000 }).catch(() => '');
              targetStateReopen = (await page.locator(`div[role="menuitemcheckbox"]:has-text("${optionText}")`).first().getAttribute('data-state').catch(() => '')) ?? '';
            }
            this.pinModelTrace(`千问.后置校验B 实际模式=${verify.trim()} 期望=${optionText}；目标项data-state=${targetStateReopen}`);

            // 【后置校验 C】localStorage 里的模式配置（千问持久化在 qianwen-web:input-capsule-* key）
            const lsMode = await page
              .evaluate(() => {
                try {
                  for (let i = 0; i < localStorage.length; i++) {
                    const k = localStorage.key(i) || '';
                    if (k.includes('input-capsule') || k.includes('cms-config')) {
                      return { key: k.slice(0, 80), value: (localStorage.getItem(k) || '').slice(0, 300) };
                    }
                  }
                } catch { /* ignore */ }
                return null;
              })
              .catch(() => null);
            this.pinModelTrace(`千问.后置校验C localStorage=${JSON.stringify(lsMode)}`);

            // 切换判定：四项任一命中即算生效（verify=首个checked、trigAfter=触发器文本、targetStateReopen/AfterClick=目标项自身态）
            switched = verify.includes(optionText) || trigAfter.includes(optionText) || targetStateReopen === 'checked' || targetStateAfterClick === 'checked';
            if (switched) {
              this.pinModelTrace(`千问.模式「${optionText}」已生效(后置校验通过)`);
            } else {
              this.pinModelTrace('千问.⚠️ 点击已执行但校验均未通过（模式疑似未变，需据 A/B/C/④ 判定根因）');
            }
            await page.keyboard.press('Escape').catch(() => {});
          }
        } else {
          this.pinModelTrace(`千问.未命中模式选项=${optionText} → 降级`);
        }
      }
    } else {
      this.pinModelTrace('千问.未定位模式触发器(BUTTON:快速) → 跳过模式钉选');
    }

    // —— 结果落盘（对齐元宝口径）——
    if (degraded) {
      this.dbg(`modelPin: ⚠️ 前向兼容降级：目标模型未定位 → 保持当前模型；模式钉选=${optionText} 实际生效=${switched}`);
      this.pinModelTrace(`切换结果=降级(前向兼容) 模型未切换(保持当前)；模式钉选=${optionText} 生效=${switched}`);
    } else if (switched) {
      const modelPart = targetModel ? ` 当前模型=${modelSwitched ? targetModel : '(未确认)'}` : '';
      this.dbg(`modelPin: ✅ 切换成功，当前模式已为「${optionText}」${targetModel ? `，当前模型=${modelSwitched ? targetModel : '(未确认)'}` : ''}`);
      this.pinModelTrace(`切换结果=成功 当前模式=${optionText}${modelPart}`);
    } else {
      this.dbg(`modelPin: ⚠️ 模式钉选未生效（选项未命中），不抛错`);
      this.pinModelTrace(`切换结果=未生效 模式钉选=${optionText} 生效=false`);
    }
  }
}
