# 元宝翻 primary 评估方案（已就绪，待真机运行）

## 完成内容
- 调研确认 harness `src/debug/test-dual-track.ts` 原生支持 `PROVIDERS=yuanbao` + `AIRUNTIME_PROMPT`，且 `postProcess`（`stripArtifactReferenceTokens`）对 netText 统一生效，足以验证 `[](@replace=N)` 是否在真实网络流被剔除。
- 按千问 §9 标准设计了 6 样本（2 短 + 2 中 + 2 长，含 600/800 字长输出压测）评估方案，写入 `yuanbao-primary-eval-plan.md`。
- 明确三项判定标准：占位符零残留、纯文字 net/sel ≥0.99、长输出无新 artifact 透出。

## 关键决策
- 本次只产出评估数据与判定，不自动翻 `captureMode='primary'`；翻 primary 是评估通过后的独立动作，需二次确认。
- 真机运行需在带显示器的机器上执行（headed Chromium + yuanbao.json storageState + 代理），由用户执行、贴回结果。

## 待办
- 用户跑完 6 样本后，基于真实 diff/数据核对三项标准；通过后另起动作翻 primary。
