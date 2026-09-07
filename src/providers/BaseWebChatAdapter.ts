import type { BrowserContext, Page } from 'playwright';
import { ProviderAdapter, ProviderConfig, WaitOptions, type CaptureAnswerResult, type CaptureMode } from './base.js';
import { ResponseExtractor } from '../extractor/ResponseExtractor.js';
import { ResponseListener, type CapturedResult } from '../network/ResponseListener.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveHardCapMs } from '../config/hardCap.js';

/** shadow 模式下网络捕获的有界超时：网络结果非权威，仅记相似度，不必等满 15s（SHADOW_NET_TIMEOUT_MS） */
const SHADOW_NET_TIMEOUT_MS = 15_000;

/** 信号 C 早期降级探测窗：网络监听在该窗内完全没匹配到候选响应（如 chatgpt 协议 pathname 失配），立即降级回 A/B，避免空等整窗卡死。 */
const SIGNAL_C_PROBE_MS = 10_000;
/** 信号 C 命中后，等 DOM 把最后若干 chunk 渲染收尾，避免 copyButton .last() 误命中用户气泡。 */
const SIGNAL_C_SETTLE_MS = 1000;
/**
 * sendPrompt 写文本前等待输入框出现的最大时长。
 * 背景（2026-08-26 翠花+Claude 交叉审评）：原先裸 `waitForSelector(sel)` 未传 timeout，
 * 回落 Playwright 默认 30s；claude 长文水合慢、输入框晚于 30s 出现在 DOM，
 * 超时抛错被当「发送失败」误判。补显式 60s（claude 水合余量充足），独立于 debug harness。
 */
const SEND_INPUT_WAIT_MS = 60_000;
/**
 * waitForResponse 整体硬上限（呼应 end-to-end-runbook.md §2）。
 * 背景：primary provider（chatgpt/claude/deepseek/qwen/qianwen/yuanbao）走信号 C（网络权威），当 DOM 容器
 * 选择器失效时网络通道会兜底补全——慢速 provider（qwen 实测 ~100s）合法耗时远超旧的 90s 约定。
 * 故取 180s 作为整体硬上限（resolveHardCapMs() 默认 180000）：① 给 qwen 这类慢速 provider 留余量；② 让调用方（Hermes/OpenClaw）
 * 能据此设定确定性的客户端超时（≥180s），避免「服务器即将成功却先被自己 90s 超时掐断」的假阴性。
 * 计算方式：从 start 起算的剩余预算 = max(0, HARD_CAP - elapsed)，确保整体 wall-clock ≤ 180s。
 */
// 整体硬上限信封（呼应 ResponseListener.RESPONSE_HARD_CAP_MS）。
// 单一解析点 `resolveHardCapMs()`（同 ResponseListener）：env > settings.json > 默认 180000。
// 与 ResponseListener 共享同一解析点，确保测试时两处一致收紧（见 decisions-log §11）。
const WAIT_RESPONSE_HARD_CAP_MS = resolveHardCapMs();

/**
 * 主流 Web Chat Provider 的通用实现基类。
 * 适用于 ChatGPT / Claude / Gemini 这类「contenteditable 输入框 + 停止按钮 + 复制按钮 + 文章容器」形态。
 * 子类只需提供 CONFIG 即可，无需重复三信号等待 / 模拟粘贴 / 提取逻辑。
 */
export abstract class BaseWebChatAdapter implements ProviderAdapter {
  abstract readonly name: string;
  abstract readonly config: ProviderConfig;
  protected extractor = new ResponseExtractor();

  /** 运行前置校验：缺少复制按钮（提取主路径）即视为未通过 P(-1) 验证，抛出清晰错误而非静默返回空 */
  /**
   * 运行前置校验：至少要有一条可用的回复提取路径，否则必然静默返回空串。
   * 判据不是「有没有复制按钮」——Gemini 这类站点复制项藏在二级菜单里、天然没有独立复制按钮，
   * 但只要有回复容器就能走 DOM + turndown 兜底，属于完全可用状态。
   */
  private assertVerified(): void {
    if (!this.config.copyButtonSelector && !this.config.responseContainerSelector) {
      throw new Error(
        `Provider "${this.name}" 尚未通过 P(-1) 验证（复制按钮与回复容器选择器均为空，无法提取回复）。` +
          `请先执行：npm run inspect -- --provider ${this.name}`,
      );
    }
  }

  /** 运行时解析真实输入框：优先主选择器，其次逐个尝试候选，返回第一个「存在」的 */
  private async resolveInputSelector(page: Page): Promise<string> {
    const cands = [this.config.inputSelector, ...(this.config.inputSelectorCandidates ?? [])].filter(
      (s): s is string => !!s,
    );
    for (const sel of cands) {
      try {
        if ((await page.locator(sel).count()) > 0) return sel;
      } catch {
        /* 该候选不可用，试下一个 */
      }
    }
    return this.config.inputSelector;
  }

  /** 调试日志：--debug 时（AIRUNTIME_DEBUG=1）输出执行链路每一步状态 */
  protected dbg(msg: string): void {
    if (process.env.AIRUNTIME_DEBUG === '1') console.log(`[airuntime:${this.name}] ${msg}`);
  }

  /**
   * 在线探测诊断：无条件追加到 data/debug/session-watch.log（不依赖 AIRUNTIME_DEBUG 开关），
   * 便于 headed 复跑后直接从文件读真实耗时与判定，无需人工贴日志。
   */
  private watchLog(rec: object): void {
    this.dbg(`[watch] ${JSON.stringify(rec)}`);
    try {
      const dir = path.join(process.cwd(), 'data', 'debug');
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(path.join(dir, 'session-watch.log'), `${new Date().toISOString()} ${JSON.stringify(rec)}\n`);
    } catch {
      /* 写入失败不影响探测主流程 */
    }
  }

  /**
   * 带重试的导航。
   * 需要代理访问的 Provider（Gemini/ChatGPT/Claude）首跳经常遇到 ERR_CONNECTION_CLOSED /
   * ERR_TIMED_OUT 这类**瞬时**链路故障，重试一次通常就通了，没必要让整个任务失败。
   */
  protected async gotoWithRetry(page: Page, url: string, attempts = 3): Promise<void> {
    let lastErr: unknown;
    for (let i = 1; i <= attempts; i++) {
      try {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
        if (i > 1) this.dbg(`导航成功（第 ${i} 次尝试）`);
        return;
      } catch (e) {
        lastErr = e;
        // 用 warn 而非 dbg：导航失败会直接决定成败，静默只会让用户看到「窗口一闪而过」而无从归因
        console.warn(
          `[airuntime:${this.name}] 导航失败（第 ${i}/${attempts} 次）：${String(e).split('\n')[0].slice(0, 120)}`,
        );
        if (i < attempts) await page.waitForTimeout(2000 * i);
      }
    }
    throw new Error(
      `打开 ${url} 失败（已重试 ${attempts} 次）：${String(lastErr).split('\n')[0]}。` +
        `若该站点需要代理，请确认代理可用。`,
    );
  }

  async openNewChat(page: Page): Promise<void> {
    this.assertVerified();
    const target = this.config.newChatUrl ?? this.config.homeUrl;
    await this.gotoWithRetry(page, target);
    const sel = await this.resolveInputSelector(page);
    await page.waitForSelector(sel, { timeout: 30000 });

    // 关键：等待前端框架水合完成。
    // 「输入框出现在 DOM」只说明模板渲染了，React/Vue 尚未挂上 onChange 监听；
    // 此时写入的文本只改 DOM value，组件 state 仍是空 → 点发送 = 发空消息（无回复、无容器）。
    // 侦察脚本能跑通、run 跑不通，差异就在这 1.5 秒。
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {
      /* 长连接页面可能永不 idle，超时即放行 */
    });
    await page.waitForTimeout(this.config.readyDelayMs ?? 1500);
    this.dbg(`openNewChat 就绪：${target}（input=${sel}）`);
  }

  /** 登录用：仅导航到首页/新会话入口，不等待输入框（登录由用户手动完成） */
  async gotoLogin(page: Page): Promise<void> {
    const target = this.config.newChatUrl ?? this.config.homeUrl;
    await this.gotoWithRetry(page, target);
    // 注意：不调用 waitForSelector，避免未登录跳转 OAuth 时因无输入框而超时关页
  }

  async sendPrompt(page: Page, prompt: string): Promise<void> {
    // 发送前强制锁定对话模式（如元宝钉回「快速回答」），避免继承 storageState 里持久化的
    // 专家/深度思考模式导致超时。best-effort：任何异常都吞掉，绝不阻断发送主流程。
    await this.pinModel(page).catch(() => {});

    const sel = await this.resolveInputSelector(page);
    await page.waitForSelector(sel, { timeout: SEND_INPUT_WAIT_MS });

    if (this.config.inputType === 'contenteditable') {
      // 模拟粘贴：CDP Input.insertText
      // 不逐字敲键、不劫持前端框架内部状态、不碰私有接口
      await page.focus(sel);
      const client = await page.context().newCDPSession(page);
      await client.send('Input.insertText', { text: prompt });
    } else {
      // textarea / input：三级兜底链路，每一步都回读校验，杜绝「静默没输进去」
      // ① fill（对多数 React 受控组件有效）
      await page.fill(sel, prompt).catch(() => {});
      if (!(await this.readInputValue(page, sel)).includes(prompt.slice(0, 4))) {
        // ② 点击聚焦后 keyboard.insertText（可信输入事件，等价真实粘贴）
        await page.click(sel).catch(() => {});
        await page.keyboard.insertText(prompt).catch(() => {});
      }
      if (!(await this.readInputValue(page, sel)).includes(prompt.slice(0, 4))) {
        // ③ 原生 setter + input 事件（绕过 React 受控值重置）
        await page
          .evaluate(
            ({ s, t }) => {
              const el = document.querySelector(s) as HTMLTextAreaElement | HTMLInputElement | null;
              if (!el) return;
              const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
              const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
              setter?.call(el, t);
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
            },
            { s: sel, t: prompt },
          )
          .catch(() => {});
      }
      const finalVal = await this.readInputValue(page, sel);
      if (!finalVal.includes(prompt.slice(0, 4))) {
        throw new Error(
          `sendPrompt: 文本未能写入输入框（selector=${sel}）。` +
            `fill / insertText / native-setter 三种方式均失败，请用 debug 脚本检查真实输入组件。`,
        );
      }
    }

    this.dbg(`输入框已写入文本（selector=${sel}）`);

    // 触发发送 + 自校验：发出去的判据不是「点击成功」，而是「提示词出现在会话区」。
    // 点击一个 <div> 发送按钮永远会"成功"，即便它此刻是禁用态，所以必须回读页面确认。
    await this.triggerSend(page);
    if (await this.waitPromptEchoed(page, prompt, 6000)) {
      this.dbg('发送成功：提示词已出现在会话区');
      return;
    }

    // 第一次没发出去 —— 多半是水合未完成导致框架 state 为空。重写一次再按 Enter。
    this.dbg('首次发送未生效，重写文本并用 Enter 重试...');
    await page.click(sel).catch(() => {});
    await page.keyboard.insertText(prompt).catch(() => {});
    await page.waitForTimeout(300);
    await page.keyboard.press('Enter').catch(() => {});
    if (await this.waitPromptEchoed(page, prompt, 8000)) {
      this.dbg('重试发送成功');
      return;
    }

    throw new Error(
      `sendPrompt: 文本已写入输入框，但消息未进入会话区（selector=${sel}）。` +
        `通常是页面未完全就绪或发送按钮处于禁用态，可调大 provider 配置的 readyDelayMs 后重试。`,
    );
  }

  /** 触发发送动作：优先点发送按钮，无按钮或点击失败则回车 */
  private async triggerSend(page: Page): Promise<void> {
    if (this.config.sendButtonSelector) {
      const clicked = await page
        .click(this.config.sendButtonSelector, { timeout: 3000 })
        .then(() => true)
        .catch(() => false);
      if (!clicked) await page.keyboard.press('Enter').catch(() => {});
    } else {
      await page.keyboard.press('Enter');
    }
  }

  /**
   * 轮询确认提示词是否真的进入了会话区（排除输入框自身）。
   * 这是「消息发出去了」唯一可靠的判据。
   */
  private async waitPromptEchoed(page: Page, prompt: string, timeoutMs: number): Promise<boolean> {
    const needle = prompt.slice(0, 20);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const echoed = await page
        .evaluate((t: string) => {
          const els = Array.from(document.querySelectorAll('p,span,div'));
          return els.some(
            (e) =>
              e.children.length === 0 &&
              !e.closest('textarea, input, [contenteditable]') &&
              (e.textContent || '').includes(t),
          );
        }, needle)
        .catch(() => false);
      if (echoed) return true;
      await page.waitForTimeout(400);
    }
    return false;
  }

  /**
   * 发送前强制锁定「模型」下拉（best-effort，绝不影响主流程）。
   * 元宝 UI 实证（2026-08-31 headed dump，decisions-log §18）——输入框上方是两类**互不相同**的控件：
   *   ① 模型下拉触发器：`<DIV class="flex shrink-0 items-center gap-2">快速回答</DIV>`（显示当前模型，点开才出选项）
   *   ② 任务模式 pill：`<SPAN class="inline-flex h-7 items-center gap-1 ...">深度研究/写作/解题/AI 生图/PPT 生成/数据分析</SPAN>` + `更多`
   * 本方法**只碰 ①**。②（尤其「深度研究」）一旦被误点会主动开启慢速模式 —— 那正是本要规避的故障，
   * 故 TASK_MODE_LABELS 列为**禁点名单**，且无论如何都不做「盲点第一个候选」这种动作。
   * SPA 渲染可能晚于 openNewChat → 先 waitForFunction 等水合；识别不到则 dump 候选后静默跳过。
   */
  protected async pinModel(page: Page): Promise<void> {
    const mp = this.config.modelPin;
    const optionText = mp?.optionText;
    // 前向兼容默认形态：未配置 modelPin → 不开模型/模式，直接打开页面输入发送（最稳妥兜底）。
    if (!optionText) {
      this.pinModelTrace('modelPin 未配置 → 跳过(默认:打开即输入发送,不定义模型/模式)');
      return;
    }
    // 前向兼容降级标记：目标模型/模式在页面上定位不到时置位 → 按默认(不钉)发送，不抛错、不追候选名。
    let degraded = false;
    /** 模型下拉里的选项文案（点击安全：点触发器只是展开下拉） */
    const MODEL_LABELS = ['快速回答', '深度思考', '专家模式', optionText];
    /** 任务模式 pill —— 禁点名单：点中会主动开启慢速模式，绝不作为触发器 */
    const TASK_MODE_LABELS = ['AI 生图', '写作', '解题', '深度研究', 'PPT 生成', '数据分析', '金融理财', '更多'];
    const ALL_KEYWORDS = [...new Set([...MODEL_LABELS, ...TASK_MODE_LABELS])];
    try {
      // 等水合：避免 openNewChat 刚导航完、模式栏尚未渲染就搜索（首轮实测命中「未定位到模式标签」）
      await page
        .waitForFunction(
          (kws: string[]) =>
            Array.from(document.querySelectorAll('*')).some((el) => {
              const t = (el.textContent || '').trim();
              return t.length > 0 && t.length <= 40 && kws.some((k) => t.includes(k));
            }),
          ALL_KEYWORDS,
          { timeout: 3000 },
        )
        .catch(() => {});

      const candidates = await page
        .evaluate((kws: string[]) => {
          const out: { tag: string; cls: string; text: string; active: boolean }[] = [];
          for (const el of Array.from(document.querySelectorAll('*'))) {
            const t = (el.textContent || '').trim();
            if (!t || t.length > 40) continue;
            if (!kws.some((k) => t.includes(k))) continue;
            const cls = typeof el.className === 'string' ? el.className : '';
            // 排除隐藏的测量节点（元宝有个 h-0 w-0 pointer-events-none 的 div 把所有标签串在一起）
            if (/pointer-events-none|(^|\s)h-0(\s|$)|(^|\s)w-0(\s|$)/.test(cls)) continue;
            const r = (el as HTMLElement).getBoundingClientRect();
            if (r.width === 0 || r.height === 0) continue;
            const active =
              (el as HTMLElement).getAttribute('aria-pressed') === 'true' ||
              (el as HTMLElement).getAttribute('data-state') === 'active' ||
              /(^|\s)(active|selected|is-active)(\s|$)/.test(cls);
            out.push({ tag: el.tagName, cls: cls.slice(0, 100), text: t.slice(0, 30), active });
          }
          const seen = new Set<string>();
          const uniq: typeof out = [];
          for (const c of out) if (!seen.has(c.text)) { seen.add(c.text); uniq.push(c); }
          return uniq.slice(0, 20);
        }, ALL_KEYWORDS)
        .catch(() => [] as { tag: string; cls: string; text: string; active: boolean }[]);

      this.dbg(`modelPin: 候选节点数=${candidates.length}`);
      for (const c of candidates)
        this.dbg(`modelPin:   <${c.tag} class="${c.cls}">${c.active ? ' [active]' : ''} ${c.text}`);

      // 诊断：任务模式 pill 若处于激活态，会独立造成慢速（与模型下拉正交），只告警不干预
      const activePill = candidates.find((c) => c.active && TASK_MODE_LABELS.some((m) => c.text.includes(m)));
      if (activePill) {
        this.dbg(`modelPin: ⚠️ 任务模式 pill「${activePill.text}」处于激活态，可能独立导致慢速（本方法不干预，见 decisions-log §18）`);
      }

      if (candidates.length === 0) {
        // 关键词文本都找不到 → 触发器可能是图标（无文字）。dump 输入框附近的 clickable 节点辅助定位。
        const near = await page
          .evaluate(() => {
            const input = document.querySelector('.ql-editor') as HTMLElement | null;
            if (!input) return [] as { tag: string; cls: string; text: string }[];
            const root = (input.closest('div')?.parentElement?.parentElement as HTMLElement) || input;
            return Array.from(root.querySelectorAll('button,[role="button"],div'))
              .slice(0, 40)
              .map((el) => {
                const cls = typeof el.className === 'string' ? el.className : '';
                const text = ((el as HTMLElement).getAttribute('aria-label') || el.textContent || '').trim().slice(0, 30);
                return { tag: el.tagName, cls: cls.slice(0, 100), text };
              })
              .filter((c) => c.text || c.cls);
          })
          .catch(() => [] as { tag: string; cls: string; text: string }[]);
        this.dbg(`modelPin: 未定位到模式文本标签；输入框附近 clickable 节点数=${near.length}`);
        for (const c of near) this.dbg(`modelPin:   <${c.tag} class="${c.cls}"> ${c.text}`);
        this.dbg('modelPin: 跳过（如需切模式请据上述节点调整定位）');
        return;
      }

      // 只在「模型下拉」域内识别触发器；任务模式 pill 一律排除，避免误点开启慢速模式
      const modelNodes = candidates.filter(
        (c) => MODEL_LABELS.some((m) => c.text.includes(m)) && !TASK_MODE_LABELS.some((m) => c.text.includes(m)),
      );
      if (modelNodes.length === 0) {
        this.dbg('modelPin: 候选中无「模型下拉」节点（只有任务模式 pill）→ 跳过，绝不盲点非模型控件');
        return;
      }

      const already = modelNodes.find((c) => c.text.includes(optionText));
      if (already) {
        this.dbg(`modelPin: 当前已是「${optionText}」（<${already.tag} class="${already.cls}">），跳过`);
        this.pinModelTrace(`当前已是「${optionText}」→ 跳过(无操作, 不触发切换)`);
        return;
      }

      // 当前模型非目标 → 点模型下拉触发器展开，再点目标选项（两步都 best-effort，失败各自落盘证据）
      const trigger = modelNodes[0];
      this.dbg(`modelPin: 当前模型「${trigger.text}」≠「${optionText}」→ 尝试切换`);
      this.pinModelTrace(`切换开始: 当前=${trigger.text} 目标=${optionText}`);

      // 取证：旧选择器 text=${trigger.text} 实际解析到哪个元素（排查 "专家模式" 子串同时命中任务 pill「专家模式使用工具…」的歧义）
      const fmLocator = page.locator(`text=${trigger.text}`).first();
      const fmCls = await fmLocator.getAttribute('class').catch(() => '?');
      const fmText = await fmLocator.innerText().catch(() => '?');
      this.pinModelTrace(`[诊断] text=${trigger.text} 首个匹配 class="${String(fmCls).slice(0, 80)}" text="${String(fmText).slice(0, 40)}"`);

      // 用触发器的真实 className 做类作用域点击，避免 text= 子串命中任务 pill
      // （"专家模式" 同时是任务 pill「专家模式使用工具，处理多步任务」的前缀，子串匹配必歧义）
      const triggerClsSel = `div.${trigger.cls.split(/\s+/).filter(Boolean).join('.')}`;
      let triggerLocator = page.locator(triggerClsSel, { hasText: trigger.text });
      if ((await triggerLocator.count()) === 0) {
        this.pinModelTrace(`[诊断] 类作用域定位 0 命中(${triggerClsSel})，回退到 text=${trigger.text}`);
        triggerLocator = fmLocator;
      } else {
        this.pinModelTrace(`[诊断] 类作用域定位命中 ${await triggerLocator.count()} 个(${triggerClsSel})`);
      }

      // 取证基线：点击触发器前，先拍一次同样标准的快照，供与点击后对照（看出多了/少了什么）
      const beforeClick = await this.scanKeywordNodes(page, MODEL_LABELS.concat(TASK_MODE_LABELS));
      this.pinModelTrace(`点击触发器前可见节点=${JSON.stringify(beforeClick)}`);

      // 点击前先让布局稳定：run B 实测触发器在点击窗口内从 y=1937 移到 y=847（页面仍在过渡/滚动），
      // Playwright 稳定性检查因元素持续移动而超时(TimeoutError)。先 scrollIntoView + 显式等待再点击。
      await triggerLocator.first().scrollIntoViewIfNeeded().catch(() => {});
      await page.waitForTimeout(1000);
      // 点击：加长超时 + 重试一次（首点仍因动画超时，二点通常在稳定后成功）
      let triggerClicked = false;
      for (let i = 0; i < 2 && !triggerClicked; i++) {
        await triggerLocator
          .first()
          .click({ timeout: 5000 })
          .then(() => { triggerClicked = true; })
          .catch((e) => this.pinModelTrace(`点击触发器失败(第${i + 1}次): ${String(e).split('\n')[0].slice(0, 200)}`));
        if (!triggerClicked) await page.waitForTimeout(800);
      }
      await page.waitForTimeout(400); // 等下拉渲染

      // 取证：点击触发器后，下拉到底开了没有？与 beforeClick 对照，区分
      // (a) 没开下拉 (b) 开了但位置不在预期 (c) 开了被过滤踢掉 (d) 合成 click 没触发框架事件（前后毫无变化）
      const afterClick = await this.scanKeywordNodes(page, MODEL_LABELS.concat(TASK_MODE_LABELS));
      this.pinModelTrace(`点击触发器后可见节点=${JSON.stringify(afterClick)}`);

      // 左栏(模式 radio)可能比右栏(模型版本)渲染得晚，多等一段再抓全量面板/radio，避免像 run A 那样漏掉左栏
      await page.waitForTimeout(800);
      const afterClickLate = await this.scanKeywordNodes(page, MODEL_LABELS.concat(TASK_MODE_LABELS));
      this.pinModelTrace(`点击触发器后+800ms可见节点=${JSON.stringify(afterClickLate)}`);

      // 取证（关键）：元宝下拉是双栏面板——左=对话模式(快速回答/深度思考/专家模式)，右=模型版本(Hy4/Hy3/DeepSeek)。
      // 上一轮只抓到 z-[2500] 右栏，左栏(含快速回答)漏掉了。这里全量 dump 所有"面板级"容器(高 z-index/绝对定位)的叶子文本，
      // 确认左栏到底在哪、长什么样、为什么之前的扫描漏掉它。
      const panels = await page
        .evaluate(() => {
          const out: Array<{ cls: string; rect: string; z: string; leaves: string[] }> = [];
          for (const el of Array.from(document.querySelectorAll('*'))) {
            const cs = getComputedStyle(el);
            const cls = typeof (el as HTMLElement).className === 'string' ? (el as HTMLElement).className : '';
            const isPanel = /z-\[/.test(cls) || (/fixed|absolute/.test(cs.position) && Number(cs.zIndex) > 100);
            if (!isPanel) continue;
            const r = (el as HTMLElement).getBoundingClientRect();
            if (r.width < 20 || r.height < 20) continue;
            const leaves: string[] = [];
            const walk = (n: Element, d: number) => {
              if (d > 8) return;
              for (const c of Array.from(n.children)) {
                const t = (c.textContent || '').trim();
                if (c.children.length === 0 && t) leaves.push(t.slice(0, 50));
                walk(c, d + 1);
              }
            };
            walk(el, 0);
            if (leaves.length === 0) continue;
            out.push({ cls: cls.slice(0, 80), rect: `${Math.round(r.x)},${Math.round(r.y)} ${Math.round(r.width)}x${Math.round(r.height)}`, z: cs.zIndex, leaves });
          }
          return out.slice(0, 12);
        })
        .catch(() => [] as Array<{ cls: string; rect: string; z: string; leaves: string[] }>);
      this.pinModelTrace(`打开的下拉全量面板=${JSON.stringify(panels)}`);

      // 取证：精准定位 快速回答/深度思考/专家模式 各自的可点击元素(左栏模式 radio)，报告 class/rect/是否落在 popover 内
      const modeTargets = await page
        .evaluate((opts: string[]) => {
          const res: Array<{ text: string; cls: string; rect: string; inPopover: boolean }> = [];
          for (const opt of opts) {
            const els = Array.from(document.querySelectorAll('*')).filter((el) => {
              const t = (el.textContent || '').trim();
              if (t !== opt) return false;
              const r = (el as HTMLElement).getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            });
            for (const el of els.slice(0, 3)) {
              const cls = typeof (el as HTMLElement).className === 'string' ? (el as HTMLElement).className : '';
              const r = (el as HTMLElement).getBoundingClientRect();
              const parentCls = (el.parentElement?.className || '').toString();
              res.push({ text: opt, cls: cls.slice(0, 60), rect: `${Math.round(r.x)},${Math.round(r.y)} ${Math.round(r.width)}x${Math.round(r.height)}`, inPopover: /z-\[/.test(parentCls) || /z-\[/.test(cls) });
            }
          }
          return res;
        }, MODEL_LABELS)
        .catch(() => [] as Array<{ text: string; cls: string; rect: string; inPopover: boolean }>);
      this.pinModelTrace(`模式radio可点击目标=${JSON.stringify(modeTargets)}`);

      // 二次扫描：下拉展开后，目标选项「应当」出现在可见节点。
      // 容错标准与首轮候选扫描一致（用 includes 而非严格相等），且必须排除隐藏测量节点
      // （元宝那个 h-0 w-0 pointer-events-none 的 div 把所有标签串在一起，不排会恒为真）。
      const expanded = await page
        .evaluate((kws: string[]) =>
          Array.from(document.querySelectorAll('*')).some((el) => {
            const t = (el.textContent || '').trim();
            if (!t || t.length > 40) return false;
            if (!kws.some((k) => t.includes(k))) return false;
            const cls = typeof el.className === 'string' ? el.className : '';
            if (/pointer-events-none|(^|\s)h-0(\s|$)|(^|\s)w-0(\s|$)/.test(cls)) return false;
            const r = (el as HTMLElement).getBoundingClientRect();
            if (r.width === 0 || r.height === 0) return false;
            return true;
          }),
          [optionText],
        )
        .catch(() => false);
      this.pinModelTrace(`下拉展开后目标可见=${expanded}`);

      // —— run F 诊断（模型优先两步走，依据 Silver 架构说明 2026-09-02）——
      // 元宝模式选择依赖模型：① Hy4 preview 仅专家模式(当前默认，故 run D 卡内只见专家模式)；
      //   ② Hy3 支持 快速回答/深度思考/专家模式；③ DeepSeek 支持 快速回答/深度思考。
      // 要钉「快速回答」必须先切模型到 Hy3/DeepSeek，模式 radio 才出现。
      // run E 已证：点「模型Hy4 preview」menuitem 只把 aria-expanded 翻 true，模型列表(Hy3/DeepSeek)既不在卡内子节点、
      //   也不替换卡内容 → 模型列表是【独立 portal 浮层】。故 run F 在步2后【全文档扫描所有浮层/子菜单】
      //   (z-[...] 面板 + role=menu/listbox/group + aria-expanded=true)，定位 Hy3 再点，验证 快速回答 radio 是否出现。
      // 全程 best-effort，收尾 Escape 防弹层干扰发送路径。

      // 目标模型（可选）：未指定则不切模型，直接在当前模型下钉模式（避免强行定义模型，符合"默认不定义模型/模式"）。
      // 前向兼容：若指定模型在页面上找不到 → 降级为「按默认发送」，不抛错、也不追其他候选名
      //   （显式 fallback 列表仍依赖猜测未来命名，不如"打不开就发"稳妥）。
      const targetModel = mp?.model;
      const TARGET_MODEL = targetModel ?? 'Hy3';
      this.pinModelTrace(`runF.目标模型=${targetModel ? targetModel : '(未指定→当前模型下钉模式)'}`);

      // 0) 先 Escape 收尾保险（纯防御）
      await page.keyboard.press('Escape').catch(() => {});
      await page.waitForTimeout(300);

      // dump 当前 z-[2500] 模型卡全子树（逐后代：tag/cls/文本/role/aria-haspopup/expanded/坐标/可点击）
      const dumpCard = async (tag: string): Promise<{ found: boolean; descendants?: any[]; error?: string }> => {
        const data = await page
          .evaluate(() => {
            const card = Array.from(document.querySelectorAll('*')).find((el) => {
              const cls = typeof (el as HTMLElement).className === 'string' ? (el as HTMLElement).className : '';
              if (!/z-\[2500\]/.test(cls)) return false;
              return (el as HTMLElement).getBoundingClientRect().width > 0;
            }) as HTMLElement | undefined;
            if (!card) return { found: false as const };
            const desc: Array<{ tag: string; cls: string; text: string; role: string; hp: string; expanded: string; rect: string; clickable: boolean }> = [];
            for (const el of Array.from(card.querySelectorAll('*'))) {
              const cls = typeof (el as HTMLElement).className === 'string' ? (el as HTMLElement).className : '';
              const t = (el.textContent || '').trim().slice(0, 30);
              const tagName = el.tagName;
              const role = (el as HTMLElement).getAttribute('role') || '';
              const hp = (el as HTMLElement).getAttribute('aria-haspopup') || '';
              const expanded = (el as HTMLElement).getAttribute('aria-expanded') || '';
              const rr = (el as HTMLElement).getBoundingClientRect();
              const clickable =
                tagName === 'BUTTON' ||
                role === 'button' ||
                role === 'menuitem' ||
                role === 'menuitemradio' ||
                role === 'option' ||
                !!hp;
              if (rr.width === 0 || rr.height === 0) continue;
              desc.push({ tag: tagName, cls: cls.slice(0, 60), text: t, role, hp, expanded, rect: `${Math.round(rr.x)},${Math.round(rr.y)} ${Math.round(rr.width)}x${Math.round(rr.height)}`, clickable });
            }
            return { found: true as const, descendants: desc.slice(0, 70) };
          })
          .catch((e) => ({ found: false as const, error: String(e).split('\n')[0].slice(0, 160) }));
        this.pinModelTrace(`${tag}=${JSON.stringify(data)}`);
        return data;
      };

      const switchBtn = page.locator('button[aria-label="切换模型"]').first();
      const switchCount = await switchBtn.count().catch(() => 0);
      this.pinModelTrace(`runF.切换模型按钮 count=${switchCount}`);
      if (switchCount > 0) {
        // 步1：点开模型详情卡
        await switchBtn.click({ timeout: 5000 }).catch((e) => this.pinModelTrace(`runF.点击切换模型失败: ${String(e).split('\n')[0].slice(0, 120)}`));
        await page.waitForTimeout(800);
        await dumpCard('runF.步1开卡后全子树');

        // 步2：点卡内模型切换器(文本含 Hy4 preview 或 模型 且可点击) → 应展开模型列表(独立浮层)
        const step2 = await page
          .evaluate(() => {
            const card = Array.from(document.querySelectorAll('*')).find((el) => {
              const cls = typeof (el as HTMLElement).className === 'string' ? (el as HTMLElement).className : '';
              return /z-\[2500\]/.test(cls) && (el as HTMLElement).getBoundingClientRect().width > 0;
            }) as HTMLElement | undefined;
            if (!card) return '未找到卡';
            const cands = Array.from(card.querySelectorAll('button,[role="button"],[aria-haspopup],div')).filter((el) => {
              const t = (el.textContent || '').trim();
              const rr = (el as HTMLElement).getBoundingClientRect();
              if (rr.width === 0 || rr.height === 0) return false;
              const clickable = el.tagName === 'BUTTON' || (el as HTMLElement).getAttribute('role') === 'button' || !!(el as HTMLElement).getAttribute('aria-haspopup');
              return clickable && (t.includes('Hy4 preview') || t.includes('模型'));
            }) as HTMLElement[];
            if (cands.length === 0) return '未找到模型切换器';
            (cands[0] as HTMLElement).click();
            return `已点模型切换器(text=${cands[0].textContent?.trim().slice(0, 20)})`;
          })
          .catch((e) => `点模型切换器异常: ${String(e).split('\n')[0].slice(0, 120)}`);
        this.pinModelTrace(`runF.步2=${step2}`);
        await page.waitForTimeout(900);

        // 步2b：全文档扫描所有浮层/子菜单（run E 漏点：模型列表是独立 portal 浮层，不在首个 z-[2500] 卡内）
        const dumpAllPanels = async (tag: string): Promise<any> => {
          const data = await page
            .evaluate((target: string) => {
              const leafText = (el: Element): string[] => {
                const out: string[] = [];
                const walk = (n: Element, d: number) => { if (d > 8) return; for (const c of Array.from(n.children)) { const t = (c.textContent || '').trim(); if (c.children.length === 0 && t) out.push(t.slice(0, 40)); walk(c, d + 1); } };
                walk(el, 0);
                return out;
              };
              const panels: Array<{ cls: string; rect: string; z: string; leaves: string[]; hasTarget: boolean; hasDeepSeek: boolean }> = [];
              for (const el of Array.from(document.querySelectorAll('*'))) {
                const cs = getComputedStyle(el);
                const cls = typeof (el as HTMLElement).className === 'string' ? (el as HTMLElement).className : '';
                const isPanel = /z-\[/.test(cls) || (/fixed|absolute/.test(cs.position) && Number(cs.zIndex) > 100);
                if (!isPanel) continue;
                const r = (el as HTMLElement).getBoundingClientRect();
                if (r.width < 20 || r.height < 20) continue;
                const leaves = leafText(el);
                if (leaves.length === 0) continue;
                panels.push({ cls: cls.slice(0, 70), rect: `${Math.round(r.x)},${Math.round(r.y)} ${Math.round(r.width)}x${Math.round(r.height)}`, z: cs.zIndex || (cls.match(/z-\[(\d+)\]/)?.[1] || ''), leaves, hasTarget: leaves.some((l) => l.includes(target)), hasDeepSeek: leaves.some((l) => l.includes('DeepSeek')) });
              }
              const menus: Array<{ role: string; rect: string; leaves: string[] }> = [];
              for (const el of Array.from(document.querySelectorAll('[role="menu"],[role="listbox"],[role="group"]'))) {
                const r = (el as HTMLElement).getBoundingClientRect();
                if (r.width === 0 || r.height === 0) continue;
                const leaves = leafText(el);
                if (leaves.length === 0) continue;
                menus.push({ role: (el as HTMLElement).getAttribute('role') || '', rect: `${Math.round(r.x)},${Math.round(r.y)} ${Math.round(r.width)}x${Math.round(r.height)}`, leaves });
              }
              const expandedEls: Array<{ tag: string; role: string; text: string; rect: string }> = [];
              for (const el of Array.from(document.querySelectorAll('[aria-expanded="true"]'))) {
                const r = (el as HTMLElement).getBoundingClientRect();
                expandedEls.push({ tag: el.tagName, role: (el as HTMLElement).getAttribute('role') || '', text: (el.textContent || '').trim().slice(0, 30), rect: `${Math.round(r.x)},${Math.round(r.y)} ${Math.round(r.width)}x${Math.round(r.height)}` });
              }
              return { panels: panels.slice(0, 16), menus: menus.slice(0, 12), expandedEls };
            }, TARGET_MODEL)
            .catch((e) => ({ error: String(e).split('\n')[0].slice(0, 160) }));
          this.pinModelTrace(`${tag}=${JSON.stringify(data)}`);
          return data;
        };
        await dumpAllPanels('runF.步2b全文档浮层扫描');

        // 步3：若指定了目标模型，则在模型列表浮层里点它；找不到 → 前向兼容降级(按默认发送)，不抛错、不追候选名。
        if (targetModel) {
          const step3 = await page
            .evaluate((target: string) => {
              const el = Array.from(document.querySelectorAll('*')).find((n) => {
                const t = (n.textContent || '').trim();
                const rr = (n as HTMLElement).getBoundingClientRect();
                if (rr.width === 0 || rr.height === 0) return false;
                const role = (n as HTMLElement).getAttribute('role');
                const clickable =
                  n.tagName === 'BUTTON' ||
                  n.tagName === 'A' ||
                  role === 'menuitem' ||
                  role === 'option' ||
                  role === 'menuitemradio' ||
                  !!(n as HTMLElement).getAttribute('aria-haspopup');
                return clickable && (t === target || t.includes(target));
              }) as HTMLElement | null;
              if (!el) return null;
              const tag = (el as HTMLElement).tagName;
              const role = (el as HTMLElement).getAttribute('role') || '';
              (el as HTMLElement).click();
              return `${tag}/${role}`;
            }, targetModel)
            .catch((e: unknown) => `异常:${String(e).split('\n')[0].slice(0, 120)}`);
          if (typeof step3 === 'string' && !step3.startsWith('异常:')) {
            this.pinModelTrace(`runF.步3=${targetModel} 命中并点击(${step3})`);
          } else {
            degraded = true;
            this.pinModelTrace(`runF.步3未命中目标模型=${targetModel} → 前向兼容降级：保持当前模型；模式钉选=${optionText} 待步4执行`);
          }
          await page.waitForTimeout(900);
          await dumpAllPanels(`runF.步3选模型后浮层扫描`);
          // 校验：全文档范围看目标模式 radio 是否出现（覆盖 portal 浮层，不再局限于首个卡）
          const modeVisible = await page
            .evaluate((opt: string) => {
              return Array.from(document.querySelectorAll('*')).some((el) => {
                const t = (el.textContent || '').trim();
                const rr = (el as HTMLElement).getBoundingClientRect();
                const role = (el as HTMLElement).getAttribute('role');
                const clickable =
                  el.tagName === 'BUTTON' ||
                  role === 'menuitemradio' ||
                  role === 'radio' ||
                  role === 'option' ||
                  !!(el as HTMLElement).getAttribute('aria-haspopup');
                return t.includes(opt) && rr.width > 0 && rr.height > 0 && clickable;
              });
            }, optionText)
            .catch(() => false);
          this.pinModelTrace(`runF.选模型后「${optionText}」radio可见=${modeVisible}`);
        } else {
          this.pinModelTrace('runF.未指定 model → 跳过模型切换，直接在当前模型下钉模式');
        }

        // 步4：真实点击「快速回答」模式 radio（role=menuitemradio，文本含 optionText，限 BUTTON/radio 排除窄描述 span）。
        // 这是 run F 之前漏掉的真实切换动作；旧逻辑用 getByText(optionText,{exact:true}) 命中非交互子 span 导致 TimeoutError。
        const clickMode = await page
          .evaluate((opt: string) => {
            const hit = Array.from(document.querySelectorAll('button,[role="menuitemradio"]')).find((el) => {
              const t = (el.textContent || '').trim();
              const rr = (el as HTMLElement).getBoundingClientRect();
              if (rr.width === 0 || rr.height === 0) return false;
              const role = (el as HTMLElement).getAttribute('role');
              const isRadio = role === 'menuitemradio' || el.tagName === 'BUTTON';
              return isRadio && t.includes(opt);
            }) as HTMLElement | undefined;
            if (!hit) return '未找到';
            (hit as HTMLElement).click();
            return `${(hit as HTMLElement).tagName}/${(hit as HTMLElement).getAttribute('role') || ''}`;
          }, optionText)
          .catch((e) => `点${optionText}异常: ${String(e).split('\n')[0].slice(0, 120)}`);
        this.pinModelTrace(`步4点${optionText}=${clickMode}`);
        await page.waitForTimeout(500);
      }

      // 收尾：收起所有残留弹层，避免遮挡后续发送路径
      await page.keyboard.press('Escape').catch(() => {});
      await page.waitForTimeout(300);
      await page.keyboard.press('Escape').catch(() => {});
      await page.waitForTimeout(300);

      if (!expanded) {
        this.dbg('modelPin: ⚠️ 下拉展开后未找到目标选项文本 → 触发器定位可能不对（见 model-pin.log）');
      }


      // 成败校验：复用首轮同一套候选扫描（MODEL_LABELS 过滤 + 排除任务域 + 排除隐藏节点），
      // 直接看「模型域触发器现在的文本是否变成 optionText」——这才是真正回答切换是否成功的信号，
      // 不依赖任何未经验证的 CSS 状态标记（该触发器是纯文本 div，不带 aria-pressed/active/selected）。
      // 用 waitForFunction 轮询到文本变化或 2s 超时，给 SPA 重渲染留时间（避免「点中了但还没渲染」误判）。
      let switched = false;
      try {
        await page.waitForFunction(
          (args: { model: string[]; task: string[]; opt: string }) =>
            Array.from(document.querySelectorAll('*')).some((el) => {
              const t = (el.textContent || '').trim();
              if (!t || t.length > 40) return false;
              if (!args.model.some((m) => t.includes(m))) return false;
              if (args.task.some((m) => t.includes(m))) return false;
              const cls = typeof el.className === 'string' ? el.className : '';
              if (/pointer-events-none|(^|\s)h-0(\s|$)|(^|\s)w-0(\s|$)/.test(cls)) return false;
              const r = (el as HTMLElement).getBoundingClientRect();
              if (r.width === 0 || r.height === 0) return false;
              return t.includes(args.opt);
            }),
          { model: MODEL_LABELS, task: TASK_MODE_LABELS, opt: optionText },
          { timeout: 2000 },
        );
        switched = true;
      } catch {
        switched = false;
      }
      if (degraded) {
        // 前向兼容兜底：目标【模型】未定位 → 不切模型、保持当前模型；但【模式】钉选(optionText)仍按设计执行
        // （这是防慢速模式继承的核心保护动作，degraded 不应阻止它）。不抛错、不报"失败"。
        // switched 反映「模式是否实际钉选成功」，如实落盘，不吞掉——避免 trace 看似"什么都没做"造成误导。
        this.dbg(`modelPin: ⚠️ 前向兼容降级：目标模型未定位 → 保持当前模型；模式钉选=${optionText} 实际生效=${switched}`);
        this.pinModelTrace(`切换结果=降级(前向兼容) 模型未切换(保持当前)；模式钉选=${optionText} 生效=${switched}`);
      } else if (switched) {
        this.dbg(`modelPin: ✅ 切换成功，当前模型已为「${optionText}」`);
        this.pinModelTrace(`切换结果=成功 当前=${optionText}`);
      } else {
        // 失败也落盘证据：重跑首轮扫描，记录当前模型域节点文本，便于判定触发点错还是选项点不中
        const after = await page
          .evaluate((args: { model: string[]; task: string[] }) => {
            const out: string[] = [];
            for (const el of Array.from(document.querySelectorAll('*'))) {
              const t = (el.textContent || '').trim();
              if (!t || t.length > 40) continue;
              if (!args.model.some((m) => t.includes(m))) continue;
              if (args.task.some((m) => t.includes(m))) continue;
              const cls = typeof el.className === 'string' ? el.className : '';
              if (/pointer-events-none|(^|\s)h-0(\s|$)|(^|\s)w-0(\s|$)/.test(cls)) continue;
              const r = (el as HTMLElement).getBoundingClientRect();
              if (r.width === 0 || r.height === 0) continue;
              out.push(t.slice(0, 30));
            }
            return Array.from(new Set(out));
          }, { model: MODEL_LABELS, task: TASK_MODE_LABELS })
          .catch(() => [] as string[]);
        this.dbg(`modelPin: ❌ 切换失败，模型域当前节点文本=${JSON.stringify(after)}（已忽略，不影响发送）`);
        this.pinModelTrace(`切换结果=失败 模型域当前文本=${JSON.stringify(after)}`);
      }
    } catch (e) {
      this.dbg(`modelPin: 切换失败（已忽略，不影响发送）：${String(e).split('\n')[0].slice(0, 100)}`);
    }
  }

  /** 诊断落盘：模式钉选每一步证据写入 data/debug/model-pin.log（UTF-8），避免终端 GBK 截断吞掉 Playwright 原始报错。
   *  与 dbg 一致：仅在 AIRUNTIME_DEBUG==='1' 时落盘，避免 7 家 provider 每次 /run 都无条件写盘（跨 provider 副作用）。 */
  protected pinModelTrace(msg: string): void {
    if (process.env.AIRUNTIME_DEBUG !== '1') return;
    try {
      const dir = path.join(process.cwd(), 'data', 'debug');
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(path.join(dir, 'model-pin.log'), `[${new Date().toISOString()}] ${msg}\n`);
    } catch { /* 落盘失败不影响主流程 */ }
  }

  /** 诊断：扫描当前可见、非隐藏测量节点中含给定关键词的节点摘要（供 before/after 对照判断下拉开没开） */
  private async scanKeywordNodes(
    page: Page,
    kws: string[],
  ): Promise<Array<{ text: string; cls: string; rect: string }>> {
    // 浏览器上下文执行，kws 必须显式传入（不能闭包引用 Node 侧变量）
    return page
      .evaluate((labels: string[]) => {
        const out: Array<{ text: string; cls: string; rect: string }> = [];
        for (const el of Array.from(document.querySelectorAll('*'))) {
          const t = (el.textContent || '').trim();
          if (!t || t.length > 40) continue;
          if (!labels.some((k) => t.includes(k))) continue;
          const cls = typeof el.className === 'string' ? el.className : '';
          if (/pointer-events-none|(^|\s)h-0(\s|$)|(^|\s)w-0(\s|$)/.test(cls)) continue;
          const r = (el as HTMLElement).getBoundingClientRect();
          if (r.width === 0 || r.height === 0) continue;
          out.push({
            text: t.slice(0, 30),
            cls: cls.slice(0, 60),
            rect: `${Math.round(r.x)},${Math.round(r.y)} ${Math.round(r.width)}x${Math.round(r.height)}`,
          });
        }
        return out.slice(0, 20);
      }, kws)
      .catch(() => [] as Array<{ text: string; cls: string; rect: string }>);
  }

  /** 回读输入框当前文本（textarea/input 取 value，contenteditable 取 textContent） */
  private async readInputValue(page: Page, sel: string): Promise<string> {
    try {
      return await page.evaluate((s) => {
        const el = document.querySelector(s) as HTMLElement | null;
        if (!el) return '';
        const tag = el.tagName.toLowerCase();
        if (tag === 'textarea' || tag === 'input') return (el as HTMLInputElement).value || '';
        return el.textContent || '';
      }, sel);
    } catch {
      return '';
    }
  }

  async waitForResponse(page: Page, opts: WaitOptions = {}): Promise<void> {
    // 默认 180s：慢速 Provider 生成 500 字长回复的流式输出常 >90s；
    // 脚本侧对 long prompt 还会再显式放大（见 test-dual-track.ts）。
    const timeout = opts.timeoutMs ?? 180_000;
    const signalA = opts.signalASelector ?? this.config.stopButtonSelector;
    const tol = opts.signalBToleranceMs ?? 1800;
    const hasContainer = !!this.config.responseContainerSelector;
    const netActive = opts.useSignalC === true && !!this.netListener;
    const start = Date.now();
    console.log(
      `[diag:waitForResponse] start netActive=${netActive} useSignalC=${opts.useSignalC} ` +
        `listener=${!!this.netListener} hasContainer=${hasContainer} ` +
        `timeout=${timeout} WAIT_HARD_CAP_MS=${WAIT_RESPONSE_HARD_CAP_MS} SIGNAL_C_PROBE_MS=${SIGNAL_C_PROBE_MS}`,
    );

    // ===== P0-2：DOM 门禁与信号 C 并行竞争，防「过时选择器单点废 provider」=====
    // 旧逻辑：DOM 容器门禁是硬前置，60s 未出现即 throw → primary（网络权威）provider 却因过时选择器直接废。
    // 新逻辑：DOM 门禁与网络监听**并行**；网络命中即放行（绕过 DOM 门禁），DOM 失败也不立即抛，
    //   而是复用 netPromise 已占的「剩余 timeout 预算」补判；两者都失败才 throw。
    // 超时预算（回应 Claude Q1，对应 runbook §2「90s 兜底」已收敛为显式 180s 硬上限，resolveHardCapMs() 默认 180000）：
    //   - DOM 门禁上限 containerGateMs = min(timeout, 60_000)，不变；且为「并行门禁」之一，不叠加。
    //   - 信号 C 探测窗 SIGNAL_C_PROBE_MS=10s（命中后等完整正文，上限 = 剩余 HARD_CAP 预算）；
    //   - 信号 B 内部硬超时 min(timeout, 90_000) 不变（仅 shadow 无信号 C 的 provider 走此路径）；
    //   - **整体硬上限 WAIT_RESPONSE_HARD_CAP_MS = 180_000**：remaining 从 start 起算
    //     = max(0, min(timeout, 180s) - elapsed)，保证整体 wall-clock ≤ 180s（与 RESPONSE_HARD_CAP_MS 同源 resolveHardCapMs()）。
    //     翠花实测 qwen（选择器失效→网络兜底补全）合法耗时 ~98.5s，180s 留足余量；调用方客户端超时须 ≥180s。
    //   - DOM 门禁与信号 C 并行（Promise.race），DOM 失败不立即 throw，而是公平给网络一次机会；
    //     网络亦失败时两者皆败才抛区分性错误。
    if (hasContainer && netActive) {
      const containerGateMs = Math.min(timeout, 60_000);
      // DOM 门禁：超时 resolve(false)（不 throw，避免挂起的 waitForSelector 泄漏为 unhandled rejection）
      const domPromise = page
        .waitForSelector(this.config.responseContainerSelector!, { timeout: containerGateMs })
        .then(() => true)
        .catch(() => false);
      // 信号 C：探测窗命中 → 等完整正文（上限 = 剩余 timeout 预算）→ 返回 true；否则 false（.catch 保证绝不 reject）
      const netPromise = (async (): Promise<boolean> => {
        const matched = await this.netListener!.waitMatched(SIGNAL_C_PROBE_MS);
        if (!matched) return false;
        const remaining = Math.max(0, Math.min(timeout, WAIT_RESPONSE_HARD_CAP_MS) - (Date.now() - start));
        const netText = await this.netListener!.waitCompleteText(remaining);
        if (!netText) return false;
        await page.waitForTimeout(SIGNAL_C_SETTLE_MS); // 等 DOM 渲染收尾，避免 .last() 命中用户气泡
        return true;
      })().catch(() => false);

      // 先并行等两者之一（谁先出结果用谁）：网络早命中 → 立即放行（保留旧快路径延迟）；
      // 否则补等另一方结果，复用已计算（或仍在等待）的网络结论，不二次调用监听。
      const first = await Promise.race([
        domPromise.then((v) => ({ t: 'dom' as const, v })),
        netPromise.then((v) => ({ t: 'net' as const, v })),
      ]);
      if (first.t === 'net' && first.v) {
        console.log(`[diag:waitForResponse] 信号C早命中 → 采信网络，跳过DOM门禁`);
        this.dbg('信号 C 早命中：网络流结束且拿到正文，采信为完成信号，跳过 DOM 门禁与信号 A/B');
        return;
      }
      const domOk = first.t === 'dom' ? first.v : await domPromise;
      const netHit = await netPromise;
      console.log(`[diag:waitForResponse] race结果 first=${first.t}/${first.v} domOk=${domOk} netHit=${netHit}`);
      if (netHit) {
        console.log(`[diag:waitForResponse] 信号C命中（晚于DOM） → 采信网络`);
        this.dbg('信号 C 命中（DOM 门禁超时或晚于网络）：网络通道成功，采信为完成信号，跳过信号 A/B');
        return;
      }
      if (domOk) {
        console.log(`[diag:waitForResponse] 走 DOM 信号 A/B（容器已出现，网络未命中）`);
        this.dbg('DOM 门禁通过但信号 C 未命中 → 走信号 A/B（网络在 captureAnswer 兜底）');
        // 继续到下方信号 A/B
      } else {
        // 区分两类失败，便于调用方排查（翠花/Claude 建议）：DOM 未出现 + 网络也未命中
        console.log(
          `[diag:waitForResponse] THROW: 容器${Math.round(containerGateMs / 1000)}s未出现 且 网络未匹配 → 抛错(ok:false)`,
        );
        throw new Error(
          `waitForResponse: 回复容器（${this.config.responseContainerSelector}）${Math.round(containerGateMs / 1000)}s 内未出现，` +
            `且网络监听也未匹配到响应。可能是该 Provider 的容器选择器已随页面改版失效，` +
            `或协议（QWEN_PROTOCOL 等）一并失效，需重新采集。`,
        );
      }
    } else if (hasContainer) {
      // 无网络监听（shadow/off）：保持旧硬门禁行为，不引入回归
      const containerGateMs = Math.min(timeout, 60_000);
      try {
        // 容器出现的门限随 timeout 缩放（长 prompt 给到 60s），避免长回复首 token 晚到被误判为「未发出」。
        await page.waitForSelector(this.config.responseContainerSelector, { timeout: containerGateMs });
        this.dbg(`回复容器已出现：${this.config.responseContainerSelector}`);
      } catch {
        console.log(
          `[diag:waitForResponse] THROW: 容器${Math.round(containerGateMs / 1000)}s未出现（无网络监听）`,
        );
        throw new Error(
          `waitForResponse: ${Math.round(containerGateMs / 1000)} 秒内未出现回复容器（${this.config.responseContainerSelector}）。` +
            `可能是消息未真正发出，或该 Provider 的容器选择器已失效，需要重新采集。`,
        );
      }
    }
    // 注：netActive 但 !hasContainer（如 gemini 无容器选择器）→ 无需门禁，直接走信号 A/B + 网络提取。

    // ===== 信号 A（主）：停止生成按钮消失 / 发送按钮恢复可点 =====
    if (signalA) {
      try {
        await page.waitForFunction(
          (sel: string) => {
            const el = document.querySelector(sel) as HTMLElement | null;
            return !el || el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true';
          },
          signalA,
          { timeout, polling: 500 },
        );
      } catch {
        // 信号 A 不可用或超时 → 退化为信号 B
      }
    }

    // ===== 信号 B（辅助）：回复容器连续 tol 毫秒无实质 DOM 变更 =====
    // 仅监听 characterData / childList（文本节点变化），过滤代码高亮、公式渲染等假变更。
    // 未配置容器选择器（如 Gemini 难以自动定位）时跳过，仅依赖信号 A。
    // 监控「最后一个」匹配容器（多轮对话时即正在生成的回复），避免误判旧消息已完成。
    if (hasContainer) {
      await page
        .waitForFunction(
          ({ sel, tol }) =>
            new Promise<boolean>((resolve) => {
              const nodes = document.querySelectorAll(sel);
              const container = (nodes.length ? nodes[nodes.length - 1] : null) as HTMLElement | null;
              if (!container) return resolve(false);
              let last = Date.now();
              const obs = new MutationObserver((muts) => {
                if (muts.some((m) => m.type === 'characterData' || m.type === 'childList')) last = Date.now();
              });
              obs.observe(container, { childList: true, characterData: true, subtree: true });
              const timer = setInterval(() => {
                if (Date.now() - last >= tol) {
                  clearInterval(timer);
                  obs.disconnect();
                  resolve(true);
                }
              }, 200);
              // 内部硬超时：防止 Promise 永不 resolve；随 timeout 缩放，但封顶 90s（runbook §2 约定），不变
              setTimeout(() => {
                clearInterval(timer);
                obs.disconnect();
                resolve(true);
              }, Math.min(timeout, 90_000));
            }),
          { sel: this.config.responseContainerSelector!, tol },
          { timeout: timeout + 5000, polling: 300 },
        )
        .catch(() => {
          /* 超时兜底：放行 */
        });
    }
  }

  async extractResponse(page: Page): Promise<string> {
    return this.extractor.extract(page, {
      copyButtonSelector: this.config.copyButtonSelector,
      responseContainerSelector: this.config.responseContainerSelector,
    });
  }

  // ===================== 网络层捕获（Step 2） =====================

  private netListener: ResponseListener | null = null;
  private netCtx: BrowserContext | null = null;

  /**
   * 网络层捕获模式：off | shadow(默认) | primary。
   * 优先级：provider.config.captureMode（显式覆盖） > 全局 NETWORK_CAPTURE 环境变量（默认 shadow）。
   * 阶段1 deepseek/qwen 设 captureMode='primary'；claude 于 2026-08-05 修复 CP1252 双重编码后翻 primary；
   * 仅 gemini 不设 → 继续读全局默认 shadow（Google 网络风控不确定性，暂缓不阻塞）。
   */
  private resolveCaptureMode(): CaptureMode {
    const override = this.config.captureMode;
    if (override === 'off' || override === 'shadow' || override === 'primary') {
      return override;
    }
    const raw = (process.env.NETWORK_CAPTURE || 'shadow').toLowerCase();
    if (raw === 'off' || raw === 'primary') return raw;
    return 'shadow';
  }

  /**
   * 在 sendPrompt 之前调用：挂 ResponseListener（仅当配置 protocol 且模式非 off）。
   * 监听挂早了才能不错过首响应（提案 §2.1）。
   *
   * 防御性清理：先 dispose 上一次可能滞留的监听。
   * 若上一次 execute 在 sendPrompt / waitForResponse 抛异常、未走到 captureAnswer（其内部 awaitNetworkCapture 才 detach），
   * 旧 listener 会滞留；它此次从未匹配过响应（matched 仍为 false），不清理的话下一轮 execute 同一响应会被它
   * 重新匹配并二次调用 response.text() —— 真实的重复 CDP 读取隐患，并非「matched=true 挡住的良性 no-op」。
   */
  beginNetworkCapture(context: BrowserContext, captureModeOverride?: CaptureMode): void {
    this.disposeNetworkCapture();
    const mode = captureModeOverride ?? this.resolveCaptureMode();
    const cfg = this.config.protocol;
    console.log(
      `[diag:beginNetworkCapture] mode=${mode} capModeOverride=${captureModeOverride ?? '(unset)'} ` +
        `protocol=${cfg ? cfg.host : '(NONE/undefined)'} encrypted=${cfg?.encrypted ?? '(n/a)'}`,
    );
    if (mode === 'off') {
      console.log('[diag:beginNetworkCapture] SKIP: mode=off');
      return;
    }
    if (!cfg || cfg.encrypted) {
      console.log('[diag:beginNetworkCapture] SKIP: protocol 为空或已加密 → 不挂监听（netListener 保持 null）');
      return;
    }
    this.netCtx = context;
    this.netListener = new ResponseListener(cfg);
    this.netListener.attach(context);
    this.dbg('network capture 监听已挂（host 匹配后跨匹配响应累积正文）');
  }

  /** 释放网络监听：detach 并清空引用。幂等，可重复调用（captureAnswer 内部与 finally 都会走到） */
  disposeNetworkCapture(): void {
    if (this.netListener && this.netCtx) {
      this.netListener.detach(this.netCtx);
    }
    this.netListener = null;
    this.netCtx = null;
  }

  /** 等待网络捕获完成并取结果；无监听 / 对方中断 → 返回 { result: null }（交由选择器兜底） */
  private async awaitNetworkCapture(
    timeoutMs: number = WAIT_RESPONSE_HARD_CAP_MS,
  ): Promise<{ result: CapturedResult | null; error?: Error }> {
    const listener = this.netListener;
    const ctx = this.netCtx;
    this.netListener = null;
    this.netCtx = null;
    if (!listener || !ctx) return { result: null };
    try {
      const result = await listener.waitForComplete(timeoutMs);
      return { result };
    } catch (err) {
      return { result: null, error: err instanceof Error ? err : new Error(String(err)) };
    } finally {
      listener.detach(ctx);
    }
  }

  /**
   * 双轨提取（Step 2）：网络捕获 + 选择器兜底，按模式选权威源。
   * - shadow（默认）：选择器为权威输出，网络结果仅计相似度、写 dbg 日志（供 Step 3 双轨验证）
   * - primary：网络为权威，失败/空则回退选择器（source='network-fallback'）
   * - off：等价于 extractResponse（beginNetworkCapture 已 no-op，网络恒 null）
   */
  async captureAnswer(
    page: Page,
    _context: BrowserContext,
    opts: { netTimeoutMs?: number; captureModeOverride?: CaptureMode } = {},
  ): Promise<CaptureAnswerResult> {
    const mode = opts.captureModeOverride ?? this.resolveCaptureMode();
    const selText = await this.extractResponse(page);
    if (mode === 'off') {
      return { text: selText, source: 'selector', selText };
    }

    // 网络超时取值：
    // - shadow：网络结果非权威（仅记相似度供 Step 3 对照），用短超时避免阻塞返回。
    //   不能纯 fire-and-forget —— ExecutionEngine.finally 会立即 page.close()，
    //   放任网络 await 落空会导致 response.text() 因 navigated-away 失败，丢失 Step 3 相似度数据。
    // - primary：网络是权威输出，需要等流式完整，超时上限跟随 WAIT_RESPONSE_HARD_CAP_MS
    //   （即 resolveHardCapMs()：env AIRUNTIME_HARD_CAP_MS > settings.json hardCapMs > 默认 180000）
    //   ——与 ResponseListener.RESPONSE_HARD_CAP_MS、waitForResponse 整体信封三处一致（同解析点），
    //   确保测试时调低/调高阈值三处同步生效，杜绝「硬编码 120s 抢在前触发」把本该继续等待的请求
    //   提前误判为截断。env 在 UAC 提权链上不继承，故以 settings.json 为可靠来源（见 decisions-log §11）。
    const netTimeoutMs = opts.netTimeoutMs ?? (mode === 'shadow' ? SHADOW_NET_TIMEOUT_MS : WAIT_RESPONSE_HARD_CAP_MS);
    const net = await this.awaitNetworkCapture(netTimeoutMs);
    const netText = net.result?.text ?? null;
    // 归一行尾（\r\n ↔ \n）后再比相似度：选择器文本（innerText）带 \r，网络流纯 \n，
    // 字面字节差会无谓压低相似度、掩盖真实内容分歧。
    const sim = similarity(selText.replace(/\r/g, ''), (netText ?? '').replace(/\r/g, ''));
    // ⚠️ 非门禁日志：此前该信息被 gated dbg 隐藏（AIRUNTIME_DEBUG 未设时不打印），导致始终缺网络侧实证。
    // 无条件打印，供一次重启即定位：网络是否真正捕获、complete 真假、匹配响应数、与 18s 硬上限关系。
    console.log(
      `[diag:captureAnswer] mode=${mode} netText=${netText ? 'present len=' + netText.length : 'NULL'} ` +
        `complete=${net.result?.complete} matched=${net.result?.matchedResponses} ` +
        `相似度=${(sim * 100).toFixed(1)}% netTimeoutMs=${netTimeoutMs} ` +
        `WAIT_RESPONSE_HARD_CAP_MS=${WAIT_RESPONSE_HARD_CAP_MS}`,
    );
    this.dbg(
      `[capture] mode=${mode} 选择器 len=${selText.length} 网络 len=${(netText ?? '').length} ` +
        `相似度=${(sim * 100).toFixed(1)}% 完整=${net.result?.complete} 匹配响应数=${net.result?.matchedResponses}`,
    );

    if (mode === 'shadow') {
      // 选择器权威；记录差异供 Step 3 自动对照
      return {
        text: selText,
        source: 'selector',
        netText,
        selText,
        similarity: sim,
        netComplete: net.result?.complete,
        // ⚠️ shadow 模式（当前仅 gemini）：对外 text 恒取自 DOM（selText，权威），
        // 其完整性不受网络捕获超时影响，故 truncated 固定为 false。
        // 网络捕获在 shadow 下仅用于记相似度（Step 3 对照），其 15s 软超时（SHADOW_NET_TIMEOUT_MS）
        // 触发不代表用户拿到的内容被截断——否则会系统性地把 gemini 正常长回复误报为 truncated:true。
        netMatchedResponses: net.result?.matchedResponses,
        truncated: false,
      };
    }

    // primary：网络优先，但需通过可信性门禁，避免搜索模式中间态（如千问"网页搜索完成"6字）
    // 劫持完整 DOM 正文（#189-A）。门禁两条（AND）：
    //   ① 绝对下限 MIN_NET_TEXT_LEN：排除空壳/极短状态提示；
    //   ② 相对下限：netText 不得明显短于 DOM 正文 selText（取 0.5 比例），
    //      否则判定为不完整/中间态，回退 DOM（selText 为权威完整源）。
    // 对普通（非搜索）模式零回归：正常回复 netText≈selText，比例≈1.0，稳定通过。
    const MIN_NET_TEXT_LEN = 50;
    const netLen = netText ? netText.length : 0;
    const selLen = selText.length;
    const netLongEnough = netLen >= MIN_NET_TEXT_LEN && (selLen === 0 || netLen >= selLen * 0.5);
    if (netText && netLongEnough) {
      return {
        text: netText,
        source: 'network',
        netText,
        selText,
        similarity: sim,
        netComplete: net.result?.complete,
        netMatchedResponses: net.result?.matchedResponses,
        truncated: net.result?.complete === false,
      };
    }
    return {
      text: selText,
      source: 'network-fallback',
      netText,
      selText,
      similarity: sim,
      netError: net.error?.message,
      netComplete: net.result?.complete,
      // 回退到 DOM（selText，权威）：返回的是完整选择器文本，故 truncated 固定 false
      // （与 shadow 同规——凡以 DOM 为最终来源，完整性不受网络层 complete 影响）。
      netMatchedResponses: net.result?.matchedResponses,
      truncated: false,
    };
  }

  async checkSessionValid(page: Page): Promise<boolean> {
    // 用于「首次登录」轮询与在线状态探测：判断是否已真正进入应用主界面（已登录）。
    // 旧的「URL 是否含 login 片段」判断在 OAuth 跳转（accounts.google.com）时会误判为已登录，
    // 改为更强信号：不在外部授权域 + 任一候选输入框可见 + 页面上不存在可见的登录按钮。
    try {
      const url = page.url();
      // 位于外部授权域（Google OAuth / Auth0 / 验证码等）或站内登录路由一律视为未登录。
      // 注意 `/login` 必须在列表里：claude.ai 未登录会重定向到 claude.ai/login，
      // 早先正则只有 signin，导致登录页被漏判。
      if (
        /accounts\.google\.com|auth0|oauth2?|captcha|hcaptcha/i.test(url) ||
        /\/(login|signin|sign-in|signup|sign-up|auth)(\/|\?|$)/i.test(url)
      ) {
        return false;
      }

      // 与 openNewChat 对齐：探测前等待前端框架水合完成。
      // 仅 domcontentloaded 时 Slate/Quill 等重编辑器尚未渲染输入框，若立刻扫描候选
      // 会误判 offline（GUI 显示「已过期」）。这是 2026-08-31 qianwen「已过期」假阳性的根因。
      // 复用各 provider 的 readyDelayMs（真实配置值，非拍脑袋）作为水合预算，并加诊断日志
      // 以便 headed 机复跑时从日志直接读出真实耗时、反推 timeout 是否够用。
      const delayMs = this.config.readyDelayMs ?? 1500;
      const h0 = Date.now();
      await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {
        /* 长连接页面可能永不 idle，超时即放行（与 openNewChat 同处理） */
      });
      await page.waitForTimeout(delayMs);
      const hydrationMs = Date.now() - h0;
      this.dbg(`checkSessionValid 水合等待 ${hydrationMs}ms（readyDelayMs=${delayMs}）`);

      const candidates = [
        this.config.inputSelector,
        ...(this.config.inputSelectorCandidates ?? []),
      ].filter((s): s is string => !!s);
      const probeResults: Array<{ sel: string; visible: boolean; ms: number }> = [];

      for (const sel of candidates) {
        const c0 = Date.now();
        let visible = false;
        try {
          // 每个候选的可见性等待预算也用 readyDelayMs（对齐执行路径，不再硬编码 800ms）。
          visible = await page.locator(sel).first().isVisible({ timeout: delayMs });
        } catch {
          // 该候选不存在或不可见，试下一个
        }
        const candMs = Date.now() - c0;
        probeResults.push({ sel, visible, ms: candMs });
        this.dbg(`checkSessionValid 候选[${sel}] 可见=${visible} 耗时=${candMs}ms`);
        if (visible) {
          // 输入框可见，但页面上若仍挂着可见的「登录」按钮，说明仍在登录页/未真正登录
          const stillOnLogin = await this.hasVisibleLoginButton(page);
          const online = !stillOnLogin;
          this.watchLog({
            provider: this.name,
            hydrationMs,
            delayMs,
            candidates: probeResults,
            hit: sel,
            stillOnLogin,
            result: online ? 'online' : 'offline',
          });
          this.dbg(
            `checkSessionValid 命中候选[${sel}] 仍在登录页=${stillOnLogin} → ${online ? 'online' : 'offline'}`,
          );
          return online;
        }
      }
      this.watchLog({
        provider: this.name,
        hydrationMs,
        delayMs,
        candidates: probeResults,
        hit: null,
        stillOnLogin: null,
        result: 'offline',
      });
      return false;
    } catch {
      this.watchLog({ provider: this.name, error: true, result: 'offline' });
      return false;
    }
  }

  /**
   * 页面上是否存在可见的登录入口——用于排除「未登录落地页也显示输入框」的情况。
   * 除文案外还看 data-testid：Claude 的登录按钮文案是 "Continue with Google"，
   * 纯靠 login/sign in 关键词匹配不到，但它带 data-testid="login-with-google"。
   */
  private async hasVisibleLoginButton(page: Page): Promise<boolean> {
    try {
      return await page.evaluate(() => {
        const LOGIN_KW =
          /(登录|登入|log\s?in|sign\s?in|注册|sign\s?up|continue with (?:google|email|sso|apple|microsoft))/i;
        const els = Array.from(document.querySelectorAll('a,button'));
        return els.some((el) => {
          const text = (el.textContent || '').trim();
          const aria = (el.getAttribute('aria-label') || '').trim();
          const tid = (el.getAttribute('data-testid') || '').trim();
          const visible = (el as HTMLElement).offsetParent !== null;
          if (!visible) return false;

          // data-testid 命中（如 Claude 的 login-with-google）直接视为登录控件
          if (/login|signin|sign-in|signup|sign-up/i.test(tid)) return true;

          const tag = el.tagName.toLowerCase();
          const hay = `${text} ${aria}`;

          if (tag === 'a') {
            // 链接：必须是（几乎）纯登录短语，避免命中帮助文档链接（如「Lottie登录动画指南」）。
            // 要求登录关键词位于文本开头附近（m.index<=2），且去除该词后剩余为空或仅极短品牌名、
            // 整段长度受限——长文档标题里的「登录」子串不会被误判为登录入口。
            const m = hay.match(
              /(登录|登入|log\s?in|sign\s?in|注册|sign\s?up|continue with (?:google|email|sso|apple|microsoft))/i,
            );
            if (!m || m.index === undefined) return false;
            const kw = m[0];
            const rest = (hay.slice(0, m.index) + hay.slice(m.index + kw.length)).trim();
            const isDominant = m.index <= 2 && (rest.length === 0 || (rest.length <= 12 && hay.length <= 18));
            return isDominant;
          }

          // button：允许更宽松的关键词匹配（真实登录按钮常带「使用 Google 登录」等前缀；按钮少为文档链接）
          return LOGIN_KW.test(hay);
        });
      });
    } catch {
      return false;
    }
  }

  /** 登录调试快照：输出 URL / 标题 / 输入框候选可见性 / 可编辑元素样本，供 --debug 定位选择器 */
  async debugSessionState(page: Page): Promise<string> {
    try {
      const url = page.url();
      const title = await page.title().catch(() => '?');
      const candidates = [
        this.config.inputSelector,
        ...(this.config.inputSelectorCandidates ?? []),
      ].filter((s): s is string => !!s);

      const inputs: string[] = [];
      for (const sel of candidates) {
        try {
          const n = await page.locator(sel).count();
          const vis = n > 0 ? await page.locator(sel).first().isVisible({ timeout: 400 }).catch(() => false) : false;
          inputs.push(`${sel} => count=${n} visible=${vis}`);
        } catch {
          inputs.push(`${sel} => err`);
        }
      }

      const loginBtn = await this.hasVisibleLoginButton(page);
      const sample = await page
        .evaluate(() => {
          const els = Array.from(
            document.querySelectorAll('[contenteditable],textarea,input'),
          );
          return els.slice(0, 10).map((e) => {
            const ce = e.getAttribute('contenteditable') || '';
            const cls = (typeof e.className === 'string' ? e.className : '').slice(0, 48);
            const label = e.getAttribute('aria-label') || '';
            return `${e.tagName.toLowerCase()}[ce="${ce}"] class="${cls}" aria="${label}"`;
          });
        })
        .catch(() => [] as string[]);

      return [
        `  URL: ${url}`,
        `  Title: ${title}`,
        `  LoginBtn(visible): ${loginBtn}`,
        `  InputCandidates:`,
        ...inputs.map((s) => `    - ${s}`),
        `  EditableEls(sample):`,
        ...sample.map((s) => `    - ${s}`),
      ].join('\n');
    } catch (e) {
      return `  debug error: ${String(e)}`;
    }
  }
}

/** 4-gram Jaccard 相似度（0~1），用于 shadow 模式双轨对照（Step 3 准备）。导出供 Step 3 双轨自动对照脚本复用。 */
export function similarity(a: string, b: string): number {
  if (a === b) return 1;
  if (!a || !b) return 0;
  const shingle = (s: string): Set<string> => {
    const set = new Set<string>();
    for (let i = 0; i + 4 <= s.length; i++) set.add(s.slice(i, i + 4));
    return set;
  };
  const A = shingle(a);
  const B = shingle(b);
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter || 1);
}
