# 元宝（yuanbao）翻 primary 真机评估方案

> 目的：在把 `src/providers/yuanbao.ts` 的 `captureMode` 从默认 `shadow` 翻成 `'primary'` 之前，按千问已验证的 §9 标准（6 样本、2短+2中+2长、纯文字相似度 ≥0.99）做双轨对照。
> 硬前置已满足：占位符 extractor strip（`1345f61`，`YUANBAO_PROTOCOL.postProcess` 挂 `stripArtifactReferenceTokens`）已在 master 验证落地。

## 一、判定标准（对齐千问）
| 检查项 | 合格线 | 数据来源 |
|---|---|---|
| 1. `[](@replace=N)` 是否被真实网络流 strip 干净 | netTextFull 中 `@replace` 出现次数 = 0 | `data/step3-dual-track.json` |
| 2. 纯文字 net/sel 相似度 | ≥ 0.99（剥离已知 artifact 后） | `similarity` 字段 |
| 3. 长输出是否有新 artifact 透出 | 无 `[](@replace=N)` 之外的未知占位符 / 文档卡片机制 | 人工核对 selTextFull / netTextFull |

## 二、样本设计（6 条，互不重复，且此前未在其它 provider 用过）
- 短（~100 字，截断占比大，易暴露早期丢失）：
  1. 用约100字说明为什么深海鱼能承受极大的水压而不被压扁。
  2. 用约100字解释为什么切开的苹果放久了表面会变黄褐色。
- 中（~200 字，覆盖多样首字）：
  3. 请用约200字说明台风是如何生成、结构包含哪些部分，并解释为什么风眼中心反而平静。
  4. 请用约200字解释光纤通信是如何把光信号远距离传输且几乎不衰减的。
- 长（~600 / ~800 字，重点压测 artifact 透出）：
  5. 请用约600字系统讲解人体免疫系统从识别到清除病原体的完整过程，并举例说明疫苗的作用原理。
  6. 请用约800字深入论述城市化进程中热岛效应的成因、表现与缓解措施，并与乡村对比。

## 三、运行命令（在带显示器的机器上跑，需以管理员/用户身份在真实桌面会话执行）
前置（CMD，每条命令独立执行）：
```
cd /d d:\vscodeworkefile\workbuddy\ai-runtime
set PATH=C:\Users\xiaoz\.workbuddy\binaries\node\versions\22.22.2;%PATH%
set AIRUNTIME_PROXY=http://127.0.0.1:7897
```
然后逐条运行（每次一个样本，**不要批量写成 .bat/.ps1**，直接用 execute_command 调用）：
```
set PROVIDERS=yuanbao& set AIRUNTIME_PROMPT=用约100字说明为什么深海鱼能承受极大的水压而不被压扁。& node_modules\.bin\tsx.cmd src\debug\test-dual-track.ts
set PROVIDERS=yuanbao& set AIRUNTIME_PROMPT=用约100字解释为什么切开的苹果放久了表面会变黄褐色。& node_modules\.bin\tsx.cmd src\debug\test-dual-track.ts
set PROVIDERS=yuanbao& set AIRUNTIME_PROMPT=请用约200字说明台风是如何生成、结构包含哪些部分，并解释为什么风眼中心反而平静。& node_modules\.bin\tsx.cmd src\debug\test-dual-track.ts
set PROVIDERS=yuanbao& set AIRUNTIME_PROMPT=请用约200字解释光纤通信是如何把光信号远距离传输且几乎不衰减的。& node_modules\.bin\tsx.cmd src\debug\test-dual-track.ts
set PROVIDERS=yuanbao& set AIRUNTIME_PROMPT=请用约600字系统讲解人体免疫系统从识别到清除病原体的完整过程，并举例说明疫苗的作用原理。& node_modules\.bin\tsx.cmd src\debug\test-dual-track.ts
set PROVIDERS=yuanbao& set AIRUNTIME_PROMPT=请用约800字深入论述城市化进程中热岛效应的成因、表现与缓解措施，并与乡村对比。& node_modules\.bin\tsx.cmd src\debug\test-dual-track.ts
```
> 注意：`AIRUNTIME_PROMPT` 不能用 `PROMPT`（CMD 保留变量，会被吞）。每条独立跑，不要一次性粘贴所有（首条交互式需确认登录态）。

## 四、产出与核对
- 数据累积写入 `data/step3-dual-track.json`（gitignored，同机可直接 Read）。
- 核对脚本（可选）：`node_modules/.bin/tsx.cmd src/debug/analyze-step3-new.ts` 按 provider 过滤汇总。
- 贴回后我会按上表三项逐项核对真实数据；任一不过即标记 unresolved，不翻 primary。

## 五、后续（评估通过后，另需二次确认）
满足上述三条后，把 `src/providers/yuanbao.ts` 追加 `captureMode: 'primary'`，提交到独立分支核对后再合 master——与千问流程一致。**本次不自动翻。**
