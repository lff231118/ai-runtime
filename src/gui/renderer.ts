// P5 Step 1 + Step 2 — 渲染层（vanilla TS，无框架）：
//   Step 1：订阅 core:status，渲染 Core 连通状态。
//   Step 2：连通后自建 EventSource 消费三态聚合 SSE，渲染在线状态区。
//          时序守卫：缺 port 绝不开连（防 127.0.0.1:undefined）。
//          幂等开门：pushStatus 的 did-finish-load 双发 → 开新连前先关旧连，杜绝双 EventSource。
//          持续通信三坑：背压(scheduleRender=rAF 批处理)、重连(onerror 徽标)、生命周期(beforeunload 关连)。

interface CoreStatusPayload {
  connected: boolean;
  reused?: boolean;
  port?: number;
  error?: string;
}

interface ProviderStatus {
  name: string;
  status: 'never_logged_in' | 'online' | 'expired';
  // 探测细节（后端新增，可选）：live=unknown 且连续失败达阈值时，本条显示为「探测失败」黄点，
  // 而非被乐观映射成的绿色「在线」——避免风控/断网时给人「一切正常」的错觉。
  live?: 'online' | 'offline' | 'unknown';
  failStreak?: number;
}
interface SnapshotMessage {
  type: 'snapshot';
  browserRunning?: boolean;
  providers: ProviderStatus[];
  // Step 4 ②：登录状态（替代 /login 原 fire-and-forget 无反馈），驱动按钮显示进度/结果。
  loginStatus?: Record<string, 'idle' | 'in_progress' | 'done' | 'error'>;
  // 各 provider 捕获模式（只读徽标用，来自 core.getSettings().captureMode；无下拉）。
  captureMode?: Record<string, { value: string; source: string }>;
}

const dot = document.getElementById('core-dot') as HTMLSpanElement;
const text = document.getElementById('core-text') as HTMLSpanElement;
const detail = document.getElementById('core-detail') as HTMLDivElement;
const pingBtn = document.getElementById('ping-btn') as HTMLButtonElement;
const streamBadge = document.getElementById('stream-badge') as HTMLSpanElement;
const providerList = document.getElementById('provider-list') as HTMLDivElement;
// Step 3：浏览器启/停控制元素
const startBtn = document.getElementById('start-btn') as HTMLButtonElement;
const stopBtn = document.getElementById('stop-btn') as HTMLButtonElement;
const offscreenToggle = document.getElementById('offscreen-toggle') as HTMLInputElement;
const browserState = document.getElementById('browser-state') as HTMLDivElement;
// 操作日志：本地 GUI 操作经 logOp 统一汇入「操作日志栏」serverLog（与 Core SSE 日志同一视图，见 #121/#122 + 选项 A）。
// 操作日志栏：服务日志流（SSE /api/stream/logs）分类 chips + 容器（按 type 过滤 + ts）
const logChips = document.getElementById('log-chips') as HTMLDivElement;
const serverLog = document.getElementById('server-log') as HTMLDivElement;
// Step 5：设置面板元素
const settingsStatus = document.getElementById('settings-status') as HTMLDivElement;
const setProxyInput = document.getElementById('set-proxy') as HTMLInputElement;
const setProxyBypassInput = document.getElementById('set-proxy-bypass') as HTMLInputElement;
const setDebugInput = document.getElementById('set-debug') as HTMLInputElement;
const setProxySource = document.getElementById('set-proxy-source') as HTMLSpanElement;
const setBypassSource = document.getElementById('set-bypass-source') as HTMLSpanElement;
const setDebugSource = document.getElementById('set-debug-source') as HTMLSpanElement;
const captureModeList = document.getElementById('capture-mode-list') as HTMLDivElement;
const modelPinList = document.getElementById('model-pin-list') as HTMLDivElement;
const saveSettingsBtn = document.getElementById('save-settings-btn') as HTMLButtonElement;
const restartBrowserBtn = document.getElementById('restart-browser-btn') as HTMLButtonElement;

const STATUS_LABEL: Record<ProviderStatus['status'], string> = {
  never_logged_in: '未登录',
  online: '在线',
  expired: '已过期',
};
// 三态配色：online 绿(.dot.ok) / expired 红(.dot.bad) / never_logged_in 灰(基色 .dot)。
const STATUS_DOT: Record<ProviderStatus['status'], string> = {
  never_logged_in: '',
  online: 'ok',
  expired: 'bad',
};

// 连续探测失败达此次数即改显「探测失败」黄点。取 2 而非 1：首次 unknown 可能只是尚未探测完
// （启动初期 / 页面水合未就绪），连续 2 次 unknown 更可能是真失败（风控 / 断网 / 页面坏状态）。
const PROBE_FAIL_WARN_AT = 2;

// ---- Step 1：Core 连通状态 ----
function renderCore(payload: CoreStatusPayload): void {
  if (payload.connected) {
    dot.className = 'dot ok';
    text.textContent = 'Core 已连接';
    const reused = payload.reused ? '复用已有 Core' : '本 GUI 新拉起 Core';
    detail.textContent = `端口 ${payload.port ?? '?'} · ${reused}`;
  } else {
    dot.className = 'dot bad';
    text.textContent = 'Core 未连通';
    detail.textContent = payload.error ? `错误：${payload.error}` : '未知错误';
  }
}

// ---- Step 2：在线状态区（消费三态聚合 SSE） ----
let es: EventSource | null = null;
let pending: SnapshotMessage | null = null;
let rafId = 0;
// 操作日志栏：服务日志流（独立 SSE，与状态流解耦；按 type 过滤 + ts）
let logEs: EventSource | null = null;
let logFilter: string = 'all';
const LOG_TYPE_LABEL: Record<string, string> = {
  call: '调用', login: '登录', detail: '细节', error: '错误', system: '系统', local: '本地', other: '其他',
};
const LOG_CHIPS: [string, string][] = [
  ['all', '全部'], ['call', '调用'], ['login', '登录'], ['system', '系统'],
  ['local', '本地'], ['detail', '细节'], ['error', '错误'], ['other', '其他'],
];
// Step 3：状态机驱动「启/停」按钮（快照的 browserRunning 是权威来源）
let browserRunning = false;
let busy: 'starting' | 'stopping' | null = null;
let currentPort: number | null = null;
// Step 4 ②：最新登录状态（来自 SSE 快照），驱动每 provider 按钮态。
let loginStatusMap: Record<string, string> = {};
// 最新捕获模式（来自 SSE 快照），驱动每 provider 只读徽标（无下拉）。
let captureModeMap: Record<string, { value: string; source: string }> = {};

// 背压控制：高频全量快照合并到一帧渲染，避免 layout thrash（单消费端流量低，本期足够）。
function scheduleRender(snapshot: SnapshotMessage): void {
  pending = snapshot;
  if (rafId) return;
  rafId = requestAnimationFrame(() => {
    rafId = 0;
    const snap = pending;
    pending = null;
    if (snap) renderProviders(snap);
  });
}

function renderProviders(snapshot: SnapshotMessage): void {
  providerList.replaceChildren();
  for (const p of snapshot.providers) {
    const card = document.createElement('div');
    card.className = 'provider-card';

    // 头部：状态点 + 名称 + 状态文字 + 只读捕获模式徽标
    const head = document.createElement('div');
    head.className = 'provider-head';
    const d = document.createElement('span');
    // 连续探测失败（持续 unknown 达阈值）：黄点 + 「探测失败」。
    // 后端三态聚合把 unknown 乐观映射为 online（防误报过期），此处据 live / failStreak
    // 还原真实探测状况，避免风控 / 断网时仍显示绿色「在线」给人一切正常的错觉。
    const probeFailed = p.live === 'unknown' && (p.failStreak ?? 0) >= PROBE_FAIL_WARN_AT;
    d.className = `dot ${probeFailed ? 'warn' : STATUS_DOT[p.status]}`.trim();
    const name = document.createElement('span');
    name.className = 'pname';
    name.textContent = p.name;
    const st = document.createElement('span');
    st.className = 'pstatus';
    st.textContent = probeFailed ? '探测失败' : STATUS_LABEL[p.status];
    // hover 提示：暴露底层 live 状态与连续失败次数，便于定位风控 / 断网 / 探测页异常。
    const tip = probeFailed
      ? `底层探测状态 unknown（连续失败 ${p.failStreak} 次）—— 多为风控拦截 / 网络不通 / 探测页异常，无法确认真实登录态`
      : `底层探测状态：${p.live ?? '尚未探测'}`;
    d.title = tip;
    st.title = tip;

    // 只读 captureMode 徽标（来自快照，无下拉；与设置面板的可编辑下拉区分）
    const cap = captureModeMap[p.name];
    const capBadge = document.createElement('span');
    capBadge.className = 'cap-badge';
    capBadge.textContent = cap ? CAP_MODE_LABELS[cap.value] ?? cap.value : 'shadow';

    head.append(d, name, st, capBadge);

    // 操作按钮区（登录 / 我已登完·保存 / 刷新登录态）
    const actions = document.createElement('div');
    actions.className = 'provider-actions';

    // Step 4：每 provider 登录/重登；状态由 SSE loginStatus 驱动。
    const ls = loginStatusMap[p.name] ?? 'idle';
    const loginBtn = document.createElement('button');
    loginBtn.className = 'btn';
    loginBtn.textContent =
      ls === 'in_progress'
        ? '登录中…'
        : ls === 'done'
          ? '已登录'
          : p.status === 'online'
            ? '重登'
            : '登录';
    loginBtn.disabled = ls === 'in_progress';
    if (ls === 'done') loginBtn.classList.add('ok');
    if (ls === 'error') loginBtn.classList.add('bad');
    loginBtn.addEventListener('click', () => void loginProvider(p.name));

    const confirmBtn = document.createElement('button');
    confirmBtn.className = 'btn muted';
    confirmBtn.textContent = '我已登完·保存';
    confirmBtn.disabled = ls === 'in_progress';
    confirmBtn.addEventListener('click', () => void confirmProvider(p.name));

    // 刷新登录态（轻量探测：调 server /refresh，复用常驻 watcher，不开发新浏览器）
    const refreshBtn = document.createElement('button');
    refreshBtn.className = 'btn muted';
    refreshBtn.textContent = '刷新登录态';
    refreshBtn.addEventListener('click', () => void refreshProvider(p.name));

    actions.append(loginBtn, confirmBtn, refreshBtn);
    card.append(head, actions);
    providerList.append(card);
  }
}

// 幂等开门：先关旧连，再按 port 建新连（防 pushStatus did-finish-load 双发导致双 EventSource 孤儿）。
function openStream(port: number): void {
  if (es) es.close();
  es = new EventSource(`http://127.0.0.1:${port}/api/stream/status`);
  es.onmessage = (ev) => {
    streamBadge.textContent = '';
    streamBadge.className = 'stream-badge hidden';
    try {
      const msg = JSON.parse(ev.data) as SnapshotMessage;
      if (msg && msg.type === 'snapshot') {
        if (typeof msg.browserRunning === 'boolean') {
          browserRunning = msg.browserRunning;
          renderControls(); // Step 3：快照即权威来源，按钮状态机跟随（含「别的客户端启/停」场景）
        }
        if (msg.loginStatus) loginStatusMap = msg.loginStatus; // Step 4 ②
        if (msg.captureMode) captureModeMap = msg.captureMode; // 只读 captureMode 徽标
        scheduleRender(msg);
      }
    } catch {
      /* 忽略坏帧 */
    }
  };
  // 重连：浏览器原生 EventSource 自动重连；此处仅给 UI 提示，不手动重建（避免与浏览器重连竞争）。
  es.onerror = () => {
    streamBadge.textContent = '状态流重连中…';
    streamBadge.className = 'stream-badge reconnecting';
    api.logGuiEvent({ kind: 'stream', event: 'error' });
  };
}

function closeStream(): void {
  if (es) {
    es.close();
    es = null;
  }
  if (rafId) {
    cancelAnimationFrame(rafId);
    rafId = 0;
  }
  closeLogStream();
}

// 操作日志栏：订阅服务日志 SSE（与状态流独立开连，互不阻塞）。
function openLogStream(port: number): void {
  if (logEs) logEs.close();
  logEs = new EventSource(`http://127.0.0.1:${port}/api/stream/logs`);
  logEs.onmessage = (ev) => {
    try {
      const msg = JSON.parse(ev.data) as { level: string; line: string; type: string; ts: number };
      appendServerLog(msg);
    } catch {
      /* 忽略坏帧 */
    }
  };
  // 原生 EventSource 自动重连；此处仅静默（无 UI 提示，避免与状态流重连提示重复）。
  logEs.onerror = () => {};
}

function closeLogStream(): void {
  if (logEs) {
    logEs.close();
    logEs = null;
  }
}

/** 追加一条服务日志（带 ts + 分类 chip；按当前 logFilter 决定是否可见） */
function appendServerLog(msg: { level: string; line: string; type: string; ts: number }): void {
  const line = document.createElement('div');
  line.dataset.type = msg.type;
  if (logFilter !== 'all' && msg.type !== logFilter) line.style.display = 'none';
  const ts = document.createElement('span');
  ts.className = 'log-ts';
  ts.textContent = new Date(msg.ts).toLocaleTimeString();
  const chip = document.createElement('span');
  chip.className = `log-chip ${msg.type}`;
  chip.textContent = LOG_TYPE_LABEL[msg.type] ?? msg.type;
  const txt = document.createElement('span');
  txt.className = 'log-line';
  txt.textContent = msg.line;
  line.append(ts, chip, txt);
  serverLog.append(line);
  serverLog.scrollTop = serverLog.scrollHeight;
}

/** 渲染分类 chips（点击切换 logFilter，并重排已有行的可见性） */
function renderLogChips(): void {
  logChips.replaceChildren();
  for (const [key, label] of LOG_CHIPS) {
    const b = document.createElement('button');
    b.className = 'log-chip-btn' + (logFilter === key ? ' active' : '');
    b.textContent = label;
    b.addEventListener('click', () => {
      logFilter = key;
      renderLogChips();
      for (const child of Array.from(serverLog.children) as HTMLElement[]) {
        const t = child.dataset.type;
        child.style.display = logFilter === 'all' || t === logFilter ? '' : 'none';
      }
    });
    logChips.append(b);
  }
}

// ---- Step 3：浏览器启/停控制（全经 HTTP control 端点，复用 Step 2 已验证链路） ----
// 状态机：idle(browserRunning=false → 启可点/停禁用) / running(browserRunning=true → 停可点/启禁用)
//        / starting|stopping(busy → 双禁用，显示进行中)。快照的 browserRunning 是权威来源，
//        覆盖「别的客户端启/停了本 browser」的场景（验收 #7）。
function renderControls(): void {
  if (busy === 'starting') {
    startBtn.disabled = true;
    stopBtn.disabled = true;
    startBtn.textContent = '启动中…';
    stopBtn.textContent = '停止';
    browserState.textContent = browserRunning ? '浏览器运行中' : '正在启动浏览器…';
  } else if (busy === 'stopping') {
    startBtn.disabled = true;
    stopBtn.disabled = true;
    startBtn.textContent = '启动';
    stopBtn.textContent = '停止中…';
    browserState.textContent = '正在停止浏览器…';
  } else if (browserRunning) {
    startBtn.disabled = true;
    stopBtn.disabled = false;
    startBtn.textContent = '已启动';
    stopBtn.textContent = '停止';
    browserState.textContent = '浏览器运行中（常驻 headed）';
  } else {
    startBtn.disabled = false;
    stopBtn.disabled = true;
    startBtn.textContent = '启动';
    stopBtn.textContent = '停止';
    browserState.textContent = '浏览器未启动';
  }
}

// 操作日志：本地 GUI 操作统一汇入「操作日志栏」serverLog（type:'local'，与 Core SSE 日志同视图、可按 chips 过滤）。
// 不塞进 system/other，避免与 Core 自身系统日志混淆；时间戳用客户端点击当下 Date.now()，无需等 SSE 往返。
function logOp(msg: string): void {
  appendServerLog({ level: 'log', line: msg, type: 'local', ts: Date.now() });
  // P7：所有 GUI 操作日志自动落盘（覆盖启停/登录/设置保存/重启等验收项），供 workbuddy 直接读取。
  try { api.logGuiEvent({ kind: 'op', msg }); } catch { /* 忽略 */ }
}

// 直连 localhost control 端点（CORS * 已开、无 CSP、不被代理拦 —— Step 2 已实证）。
// 返回 HTTP 状态码（网络错误返回 0），并在 GUI 操作日志区记录请求与响应原文，
// 方便核对「操作是否正确 + 服务端返回了什么」（与终端 A 的 server 日志互为印证）。
async function postControl(path: string, body?: unknown): Promise<number> {
  if (currentPort == null) {
    logOp(`✗ 无 Core 端口，无法调用 ${path}`);
    return 0;
  }
  const url = `http://127.0.0.1:${currentPort}${path}`;
  const payload = body !== undefined ? JSON.stringify(body) : undefined;
  logOp(`→ POST ${path}${payload ? ' ' + payload : ''}`);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
    });
    const txt = await res.text();
    logOp(`← ${path} HTTP ${res.status} ${txt}`);
    return res.status;
  } catch (e) {
    logOp(`✗ ${path} 网络错误：${String(e).split('\n')[0]}`);
    return 0;
  }
}

// Step 4 ③：强制保存接口需要读响应体里的 {ok, reason}，故单独一个返回 JSON 的 POST（与 postControl 同源）。
async function postJson(path: string): Promise<{ status: number; json: unknown }> {
  if (currentPort == null) {
    logOp(`✗ 无 Core 端口，无法调用 ${path}`);
    return { status: 0, json: null };
  }
  const url = `http://127.0.0.1:${currentPort}${path}`;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    const txt = await res.text();
    let json: unknown = null;
    try {
      json = JSON.parse(txt);
    } catch {
      /* 非 JSON 响应（如 500 文本） */
    }
    logOp(`← ${path} HTTP ${res.status} ${txt}`);
    return { status: res.status, json };
  } catch (e) {
    logOp(`✗ ${path} 网络错误：${String(e).split('\n')[0]}`);
    return { status: 0, json: null };
  }
}

// Step 4 ①：触发登录（弹出 headed 浏览器手动登录；自动检测或点「我已登完·保存」）。
async function loginProvider(name: string): Promise<void> {
  logOp(`→ 触发登录 ${name}：请在弹出的浏览器中手动完成登录`);
  await postControl(`/api/providers/${name}/login`, { loginTimeoutMs: 600000 });
}

// Step 4 ③：强制保存兜底——后端会先跑 checkSessionValid 终检，失败不写盘并带 reason。
async function confirmProvider(name: string): Promise<void> {
  const r = await postJson(`/api/providers/${name}/login/confirm`);
  const j = r.json as { ok?: boolean; reason?: string } | null;
  if (r.status === 200 && j?.ok) {
    logOp(`✓ ${name} 登录态已保存（校验通过）`);
  } else {
    logOp(`✗ ${name} 保存未执行：${j?.reason ?? 'HTTP ' + r.status}`);
  }
}

// 在线状态栏「刷新登录态」：轻量探测（server /refresh → watcher.checkOnce），不开发新浏览器。
async function refreshProvider(name: string): Promise<void> {
  logOp(`→ 刷新登录态 ${name}（轻量探测）`);
  const r = await postJson(`/api/providers/${name}/refresh`);
  const j = r.json as { ok?: boolean; status?: string; code?: string; message?: string } | null;
  if (r.status === 200 && j?.ok) {
    logOp(`✓ ${name} 登录态探测：${j.status}`);
  } else {
    logOp(`✗ ${name} 刷新失败：${j?.code ?? 'HTTP ' + r.status}${j?.message ? ' · ' + j.message : ''}`);
  }
}

async function startBrowser(): Promise<void> {
  if (busy || browserRunning) return;
  busy = 'starting';
  renderControls();
  const status = await postControl('/api/control/start', { offscreen: offscreenToggle.checked });
  if (status !== 200) logOp(`⚠ 启动未成功（HTTP ${status}）`);
  // 状态机以快照为准：server 在 start 完成后广播 browserRunning，下一帧快照会更新；
  // 此处清 busy 避免卡在「启动中」（即便快照略有延迟）。
  busy = null;
  renderControls();
}

async function stopBrowser(): Promise<void> {
  if (busy || !browserRunning) return;
  // 低摩擦危险动作加二次确认：停止会中断正在进行的 CLI run（已知限制 §8）。
  // Step 3 把"中断浏览器"的触发门槛从高摩擦的 kill/关终端，降成了随手一点「停」，
  // 故配确认闸；纯 UI 层、不引入 Core 层 run 追踪（不违反「不为未验证需求预建」）。
  if (!window.confirm('停止浏览器可能会中断正在进行的 CLI 请求，确定要停止吗？')) return;
  busy = 'stopping';
  renderControls();
  const status = await postControl('/api/control/stop');
  if (status !== 200) logOp(`⚠ 停止未成功（HTTP ${status}）`);
  busy = null;
  renderControls();
}

// off-screen 偏好持久化（GUI 局部，server 无状态；每次「启」带当前值，见 plan §8）。默认开。
const OFFSCREEN_KEY = 'airuntime.gui.offscreen';
offscreenToggle.checked = localStorage.getItem(OFFSCREEN_KEY) !== 'false';
offscreenToggle.addEventListener('change', () => {
  localStorage.setItem(OFFSCREEN_KEY, String(offscreenToggle.checked));
});
startBtn.addEventListener('click', () => void startBrowser());
stopBtn.addEventListener('click', () => void stopBrowser());
logOp('GUI 已就绪，等待操作…');
renderControls(); // 初始渲染（browserRunning 默认 false → idle）

// ---- Step 5：设置面板（GET 填充 / PUT 保存 / 重启应用代理）----
const CAP_MODE_LABELS: Record<string, string> = {
  off: '关闭',
  shadow: '影子(选择器权威)',
  primary: '主(网络权威)',
};

// #161：仅对「支持 modelPin 的 provider」渲染行（本版=千问+元宝）。
// 模式下拉选项须逐字匹配各 provider DOM 真实标签（千问「快速」≠ 元宝「快速回答」）。
// ⚠️ #191 修正：千问真实模式 = 「快速」/「思考研究」，**没有「深度思考」也没有「专家模式」**。
//    证据（data/debug/model-pin.log）：钉「深度思考」3 次全部 `模式选项「深度思考」count=0`
//    未命中；「思考研究」count=1 且切换成功 2 次（09-03 01:19 / 02:57）。此前误写成
//    「深度思考」会导致选了也静默降级（与用户遇到的「切了没生效」同因）。
const PROVIDER_MODE_OPTIONS: Record<string, string[]> = {
  qianwen: ['快速', '思考研究'],
  yuanbao: ['快速回答', '深度思考', '专家模式'],
};
// 已知模型列表（下拉选项；易过时，以各 provider 当前页面为准）。
// 元宝当前模型：Hy3 / DeepSeek / Hy4 preview（2026-09-04 核实）；千问当前模型：3.7 系列 + 3.6-Flash（截图核实）。
const PROVIDER_MODEL_DATALIST: Record<string, string[]> = {
  qianwen: ['Qwen3.7-千问', 'Qwen3.8-Max', 'Qwen3.7-Max', 'Qwen3.6-Flash'],
  yuanbao: ['Hy3', 'DeepSeek', 'Hy4 preview'],
};
const MODE_PIN_NONE = '__none__'; // 不钉哨兵值
// 「不钉」哨兵项的显示文案：各 provider 出厂默认不同，须逐字说明「回落到什么」
// （元宝出厂=不钉；千问出厂=钉快速——选「不钉」是回落出厂快速，非真的无钉选）。
// 语义保留「删 key → 回落 CONFIG」（见 #161 设计），仅文案对齐真实行为，不碰 boot 回灌逻辑。
const MODE_PIN_NONE_LABEL: Record<string, string> = {
  qianwen: '不钉(回落出厂默认·快速)',
  yuanbao: '不钉(出厂默认)',
};

/** 渲染各 provider 的 captureMode 下拉（含 source 徽标 + 生效方式标注） */
function renderCaptureModeRows(
  captureMode: Record<string, { value: string; source: string }>,
): void {
  captureModeList.replaceChildren();
  for (const [name, info] of Object.entries(captureMode)) {
    const row = document.createElement('div');
    row.className = 'row';
    const label = document.createElement('span');
    label.textContent = name;
    label.style.width = '72px';
    label.style.flex = '0 0 auto';
    const sel = document.createElement('select');
    sel.className = 'set-input';
    sel.style.flex = '0 0 auto';
    sel.style.width = '150px';
    for (const mode of ['off', 'shadow', 'primary']) {
      const opt = document.createElement('option');
      opt.value = mode;
      opt.textContent = CAP_MODE_LABELS[mode];
      if (mode === info.value) opt.selected = true;
      sel.appendChild(opt);
    }
    sel.dataset.provider = name;
    const src = document.createElement('span');
    src.className = 'muted';
    src.textContent = `来源:${info.source} · 下次对话生效`;
    if (name === 'gemini' && info.value === 'primary') {
      src.textContent += ' ⚠风控';
      src.style.color = '#ffc107';
    }
    row.append(label, sel, src);
    captureModeList.append(row);
  }
}

/** #161：渲染各 provider 的模型/模式钉选行（模式下拉 + 可选模型输入框 + 不钉项 + 精确比对提示） */
function renderModelPinRows(
  modelPin: Record<string, { value: { model?: string; optionText: string } | null; source: string }>,
): void {
  modelPinList.replaceChildren();
  for (const [name, opts] of Object.entries(PROVIDER_MODE_OPTIONS)) {
    const current = modelPin[name]?.value ?? null;
    const row = document.createElement('div');
    row.className = 'row';
    const label = document.createElement('span');
    label.textContent = name;
    label.style.width = '72px';
    label.style.flex = '0 0 auto';

    // 模式下拉（含「不钉」哨兵）
    const modeSel = document.createElement('select');
    modeSel.className = 'set-input';
    modeSel.style.flex = '0 0 auto';
    modeSel.style.width = '130px';
    modeSel.dataset.provider = name;
    modeSel.dataset.kind = 'mode';
    const noneOpt = document.createElement('option');
    noneOpt.value = MODE_PIN_NONE;
    noneOpt.textContent = MODE_PIN_NONE_LABEL[name] ?? '不钉(出厂默认)';
    modeSel.appendChild(noneOpt);
    for (const mode of opts) {
      const opt = document.createElement('option');
      opt.value = mode;
      opt.textContent = mode;
      if (current && current.optionText === mode) opt.selected = true;
      modeSel.appendChild(opt);
    }
    if (!current) modeSel.value = MODE_PIN_NONE;

    // 模型下拉（含「不钉/默认」哨兵，与模式下拉同构）
    const modelSel = document.createElement('select');
    modelSel.className = 'set-input';
    modelSel.style.flex = '0 0 auto';
    modelSel.style.width = '150px';
    modelSel.dataset.provider = name;
    modelSel.dataset.kind = 'model';
    const modelNoneOpt = document.createElement('option');
    modelNoneOpt.value = MODE_PIN_NONE;
    modelNoneOpt.textContent = '不钉(默认模型)';
    modelSel.appendChild(modelNoneOpt);
    for (const m of PROVIDER_MODEL_DATALIST[name] ?? []) {
      const opt = document.createElement('option');
      opt.value = m;
      opt.textContent = m;
      if (current?.model && current.model === m) opt.selected = true;
      modelSel.appendChild(opt);
    }
    if (!current?.model) modelSel.value = MODE_PIN_NONE;

    const src = document.createElement('span');
    src.className = 'muted';
    src.textContent = `来源:${modelPin[name]?.source ?? 'config'} · 下次对话生效`;

    row.append(label, modeSel, modelSel, src);
    modelPinList.append(row);
  }
}


/** 拉取当前设置并填充表单 */
async function loadSettings(): Promise<void> {
  if (currentPort == null) return;
  try {
    const res = await fetch(`http://127.0.0.1:${currentPort}/api/settings`);
    const s = (await res.json()) as {
      proxy: { value: string | null; source?: string; requiresRestart?: boolean };
      proxyBypass: { value: string | null; source?: string };
      captureMode: Record<string, { value: string; source: string }>;
      modelPin: Record<string, { value: { model?: string; optionText: string } | null; source: string }>;
      debug: { value: boolean; source?: string };
      pendingRestart: { proxy: boolean };
    };
    setProxyInput.value = s.proxy.value ?? '';
    setProxyBypassInput.value = s.proxyBypass.value ?? '';
    setDebugInput.checked = s.debug.value;
    setProxySource.textContent = s.proxy.source ? `来源:${s.proxy.source}` : '';
    setBypassSource.textContent = s.proxyBypass.source ? `来源:${s.proxyBypass.source}` : '';
    setDebugSource.textContent = s.debug.source ? `来源:${s.debug.source}` : '';
    renderCaptureModeRows(s.captureMode);
    renderModelPinRows(s.modelPin);
    // #190：「重启浏览器」常态可用（不再限定仅代理变更后才启用），便于随时重建浏览器应用全部设置
    restartBrowserBtn.disabled = false;
    if (s.pendingRestart.proxy) {
      settingsStatus.textContent = '⚠ 代理已修改，需点「重启浏览器」生效';
      settingsStatus.style.color = '#ffc107';
    } else {
      settingsStatus.textContent = '';
      settingsStatus.style.color = '';
    }
  } catch (e) {
    logOp(`✗ 加载设置失败：${String(e).split('\n')[0]}`);
  }
}

/** 保存设置：组装 patch → PUT；处理 gemini 二次确认 + requiresRestart 提示 */
async function saveSettings(): Promise<void> {
  if (currentPort == null) return;
  const captureMode: Record<string, string> = {};
  captureModeList.querySelectorAll('select[data-provider]').forEach((el) => {
    const sel = el as HTMLSelectElement;
    const name = sel.dataset.provider!;
    captureMode[name] = sel.value;
  });

  // #161：构建 modelPin patch（不钉→null；否则 {optionText, model?}）
  const modelPin: Record<string, { model?: string; optionText: string } | null> = {};
  modelPinList.querySelectorAll('select[data-kind="mode"]').forEach((el) => {
    const sel = el as HTMLSelectElement;
    const name = sel.dataset.provider!;
    const modeVal = sel.value;
    if (modeVal === MODE_PIN_NONE) {
      modelPin[name] = null;
      return;
    }
    const modelEl = modelPinList.querySelector<HTMLSelectElement>(
      `select[data-kind="model"][data-provider="${name}"]`,
    );
    const rawModel = modelEl?.value.trim() ?? '';
    const modelVal = rawModel === MODE_PIN_NONE ? '' : rawModel;
    modelPin[name] = modelVal ? { optionText: modeVal, model: modelVal } : { optionText: modeVal };
  });

  // gemini 翻 primary：二次确认（警告非阻止，R3 定位）
  if (captureMode['gemini'] === 'primary') {
    if (!window.confirm('gemini 翻为 primary 捕获模式可能触发 Google 风控 429（见 decisions-log §1）。确定要继续吗？')) {
      await loadSettings(); // 撤销下拉选择
      return;
    }
  }

  const patch = {
    proxy: setProxyInput.value.trim() || null,
    proxyBypass: setProxyBypassInput.value.trim() || null,
    captureMode,
    modelPin,
    debug: setDebugInput.checked,
  };
  logOp(`→ PUT /api/settings ${JSON.stringify(patch)}`);
  try {
    const res = await fetch(`http://127.0.0.1:${currentPort}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    const txt = await res.text();
    logOp(`← /api/settings HTTP ${res.status} ${txt}`);
    const j = JSON.parse(txt) as { ok?: boolean; requiresRestart?: boolean };
    if (res.ok && j.ok) {
      if (j.requiresRestart) {
        settingsStatus.textContent = '✓ 已保存（代理需重启浏览器生效）';
        settingsStatus.style.color = '#ffc107';
        restartBrowserBtn.disabled = false;
      } else {
        settingsStatus.textContent = '✓ 已保存，立即生效';
        settingsStatus.style.color = '#3ddc84';
      }
      await loadSettings(); // 刷新 source 徽标
    } else {
      settingsStatus.textContent = `✗ 保存失败：${txt}`;
      settingsStatus.style.color = '#ff5c5c';
    }
  } catch (e) {
    logOp(`✗ 保存设置网络错误：${String(e).split('\n')[0]}`);
  }
}

/** #190：重启浏览器（常态可用）——stop→start 重建浏览器并应用当前全部设置（含代理 / modelPin） */
async function restartBrowser(): Promise<void> {
  if (currentPort == null) return;
  if (!window.confirm('重启浏览器会中断正在进行的任务，确定要重启吗？')) return;
  logOp('→ POST /api/settings/restart（重启浏览器并应用当前设置）');
  try {
    const res = await fetch(`http://127.0.0.1:${currentPort}/api/settings/restart`, {
      method: 'POST',
    });
    const txt = await res.text();
    logOp(`← /api/settings/restart HTTP ${res.status} ${txt}`);
    if (res.ok) {
      settingsStatus.textContent = '✓ 浏览器已重启（设置已应用）';
      settingsStatus.style.color = '#3ddc84';
      await loadSettings();
      renderControls();
    } else {
      settingsStatus.textContent = `✗ 重启失败：${txt}`;
      settingsStatus.style.color = '#ff5c5c';
    }
  } catch (e) {
    logOp(`✗ 重启网络错误：${String(e).split('\n')[0]}`);
  }
}

saveSettingsBtn.addEventListener('click', () => void saveSettings());
restartBrowserBtn.addEventListener('click', () => void restartBrowser());

// ---- 主流程：core:status 到达 → 渲染 Core + （连通且有 port 时）开 SSE ----
function onCoreStatus(payload: CoreStatusPayload): void {
  renderCore(payload);
  // 时序守卫：缺 port 绝不开连（Step 1 Bug 7 同类，防 127.0.0.1:undefined 建连）。
  if (payload.connected && typeof payload.port === 'number') {
    currentPort = payload.port; // Step 3：control 端点所需 port
    api.logGuiEvent({ kind: 'core', event: 'connected', reused: payload.reused ?? false, port: payload.port });
    openStream(payload.port);
    openLogStream(payload.port); // 操作日志栏：服务日志流
    renderLogChips();
    void loadSettings(); // Step 5：连通后填充设置面板
  } else {
    currentPort = null;
    api.logGuiEvent({ kind: 'core', event: 'disconnected', error: payload.error });
    closeStream();
  }
}

const api = (window as unknown as { airuntime: {
  onCoreStatus: (cb: (p: CoreStatusPayload) => void) => void;
  pingCore: () => void;
  logGuiEvent: (entry: unknown) => void;
} }).airuntime;

api.onCoreStatus(onCoreStatus);
pingBtn.addEventListener('click', () => api.pingCore());

// 加载即主动请求一次状态，避免主进程初始推送在渲染层未就绪时丢失（IPC 竞态）。
api.pingCore();

// 通道生命周期：窗口销毁前显式关闭 SSE，杜绝孤儿。
window.addEventListener('beforeunload', () => closeStream());

// ---- 侧边导航：页面切换（控制台 / 在线状态 / 操作日志 / 设置 独立全页显示） ----
const navButtons = Array.from(
  document.querySelectorAll<HTMLButtonElement>('.nav-btn'),
);
const pageEls = Array.from(document.querySelectorAll<HTMLElement>('.page'));
const pageTitleEl = document.getElementById('page-title') as HTMLHeadingElement | null;
const PAGE_TITLES: Record<string, string> = {
  console: '控制台',
  online: '在线状态',
  logs: '操作日志',
  settings: '设置',
};
function showPage(key: string): void {
  for (const p of pageEls) {
    p.classList.toggle('active', p.id === `page-${key}`);
  }
  for (const b of navButtons) {
    b.classList.toggle('active', b.dataset.page === key);
  }
  if (pageTitleEl) pageTitleEl.textContent = PAGE_TITLES[key] ?? key;
}
for (const b of navButtons) {
  b.addEventListener('click', () => showPage(b.dataset.page ?? ''));
}
showPage('console');
