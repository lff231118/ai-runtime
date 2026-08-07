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
}
interface SnapshotMessage {
  type: 'snapshot';
  providers: ProviderStatus[];
}

const dot = document.getElementById('core-dot') as HTMLSpanElement;
const text = document.getElementById('core-text') as HTMLSpanElement;
const detail = document.getElementById('core-detail') as HTMLDivElement;
const pingBtn = document.getElementById('ping-btn') as HTMLButtonElement;
const streamBadge = document.getElementById('stream-badge') as HTMLSpanElement;
const providerList = document.getElementById('provider-list') as HTMLDivElement;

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
    const row = document.createElement('div');
    row.className = 'row';
    const d = document.createElement('span');
    d.className = `dot ${STATUS_DOT[p.status]}`.trim();
    const name = document.createElement('span');
    name.textContent = p.name;
    const st = document.createElement('span');
    st.className = 'muted';
    st.textContent = STATUS_LABEL[p.status];
    row.append(d, name, st);
    providerList.append(row);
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
      if (msg && msg.type === 'snapshot') scheduleRender(msg);
    } catch {
      /* 忽略坏帧 */
    }
  };
  // 重连：浏览器原生 EventSource 自动重连；此处仅给 UI 提示，不手动重建（避免与浏览器重连竞争）。
  es.onerror = () => {
    streamBadge.textContent = '状态流重连中…';
    streamBadge.className = 'stream-badge reconnecting';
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
}

// ---- 主流程：core:status 到达 → 渲染 Core + （连通且有 port 时）开 SSE ----
function onCoreStatus(payload: CoreStatusPayload): void {
  renderCore(payload);
  // 时序守卫：缺 port 绝不开连（Step 1 Bug 7 同类，防 127.0.0.1:undefined 建连）。
  if (payload.connected && typeof payload.port === 'number') {
    openStream(payload.port);
  } else {
    closeStream();
  }
}

const api = (window as unknown as { airuntime: {
  onCoreStatus: (cb: (p: CoreStatusPayload) => void) => void;
  pingCore: () => void;
} }).airuntime;

api.onCoreStatus(onCoreStatus);
pingBtn.addEventListener('click', () => api.pingCore());

// 加载即主动请求一次状态，避免主进程初始推送在渲染层未就绪时丢失（IPC 竞态）。
api.pingCore();

// 通道生命周期：窗口销毁前显式关闭 SSE，杜绝孤儿。
window.addEventListener('beforeunload', () => closeStream());
