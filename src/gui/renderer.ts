// P5 Step 1 — 渲染层（vanilla TS，无框架）：订阅 core:status，渲染连通状态。
// 这是最小闭环的 UI 占位，仅验证 P5/P6 强耦合前提（GUI 能连/起 Core 并拿到 health）。

interface CoreStatusPayload {
  connected: boolean;
  reused?: boolean;
  port?: number;
  error?: string;
}

const dot = document.getElementById('core-dot') as HTMLSpanElement;
const text = document.getElementById('core-text') as HTMLSpanElement;
const detail = document.getElementById('core-detail') as HTMLDivElement;
const pingBtn = document.getElementById('ping-btn') as HTMLButtonElement;

function render(payload: CoreStatusPayload): void {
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

const api = (window as unknown as { airuntime: {
  onCoreStatus: (cb: (p: CoreStatusPayload) => void) => void;
  pingCore: () => void;
} }).airuntime;

api.onCoreStatus(render);
pingBtn.addEventListener('click', () => api.pingCore());

// 加载即主动请求一次状态，避免主进程初始推送在渲染层未就绪时丢失（IPC 竞态）。
api.pingCore();
