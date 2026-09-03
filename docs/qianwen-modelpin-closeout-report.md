# 千问（Qianwen 国内版）模型/模式钉选 — 收口核验报告（供 Claude 最终核验）

> **报告性质声明（必读）**：本报告是**收口核验报告**。结论先行：
> - **模式切换功能正确、已由真机后置校验 A/B/C 闭环证实** ✅（a2 轮末行 `切换结果=成功 当前=思考研究`，A=触发器文本=思考研究 / B=实际模式=思考研究 / C=localStorage `modeId:expertMode activeLabel:思考研究` 三项全过）。
> - **模型切换功能正确、已由真机后置校验 M 闭环证实** ✅（m1 轮末行 `切换结果=成功 当前模式=快速 当前模型=Qwen3.6-Flash`，M=读回实际模型=Qwen3.6-Flash=期望——此读回成功是**自包含、可独立证实**的硬事实）。「非误读持久化（即真实切换而非读回既有态）」的判定依据：`model-pin.log` **L205（02:58:49）曾点击设为 Qwen3.8-Max**，**L219（03:04:40）m1 前 17 分钟独立读回当前模型=Qwen3.8-Max 且无任何介入切换操作**，故 m1 从 Qwen3.8-Max→Qwen3.6-Flash 为真实切换。⚠️ 该基线证据来自**跨文件推断**（model-pin.log），m1.log 自身未含切换前独立读数，强度**低于**模式 A/B/C 三项自包含校验；不可与「后置校验 M 生效=true」混同为同等强度证明。
> - **出厂默认钉「快速」已落代码并真机证实** ✅（baseline 轮末行 `切换结果=成功 当前=快速`，菜单展开后当前=快速→早返回）。
> - **修复代码 `TSC_EXIT=0`**：`qianwen.ts` 专属 override（v6）+ `BaseWebChatAdapter.ts` 2 处 `private→protected` 放宽（零逻辑变更，其余 6 家不受影响）。
> - **GUI 千问 + 元宝统一下拉改造（类比 #161）已与用户约定：千问收口后即启动，不污染本次收口**。

---

## 1. 背景与问题

千问（qianwen，国内版 www.qianwen.com）provider 在 `/run` 发送前需把**模式**钉到确定状态，避免继承 `storageState` 里保存的非默认慢速模式（思考研究），且保留前向兼容降级（模型改名/停用后仍可用）。

需求演进（Silver 2026-09-02 拍板「给国内版千问也做成元宝这个样子」）：千问 provider 发送前钉模式 + 前向兼容降级。依据《千问模型及模式切换结构报告》（2026-09-02 探针实跑，qianwen-web/4.3.8）。

后续决断（2026-09-03）：出厂默认钉「快速」（`CONFIG.modelPin = { optionText: '快速' }`），彻底解决"继承 storageState 慢速模式"原始问题；元宝侧因其快标签体系不同（"快速回答"）且属 GUI 统一阶段，本轮不动。

---

## 2. 根因诊断结论（已实证，证据充分）

千问与元宝**根本结构差异**（决定不能照搬元宝基类）：

- 元宝：模型 → portal → 模式 radio，**两级联动**（模式 radio 依赖先切模型）。
- 千问：**模型 / 模式是两套完全独立的控件**，无 portal 浮层，均为内联 Radix 菜单：
  - 模型切换：顶部 `DIV[aria-expanded]:has-text("Qwen")` → `role=dialog` 面板 → `div.group.bg-capsule:has-text(模型名)`。
  - 模式切换：底部胶囊 `BUTTON:has-text("快速")` → `role=menu` → `div[role=menuitemcheckbox][data-state]`（Radix **Checkbox**，非元宝的 menuitemradio）。
- → 元宝基类的「两级联动 + 模型域过滤」逻辑**不能照搬**千问；千问必须**专属 override**。

**功能正确性 = 铁证已坐实（独立于代码版本）**：Silver 目测四轮「已完成思考」行为矩阵——思考研究场景（磁铁/指南针/呼气白雾）均出现「已完成思考」（快速模式专属行为产物），baseline（无 modelPin）不出现 → **千问 modelPin override 功能本身正确、一直生效**。该证据不依赖 v1–v4 任何一版的代码上报，是功能层结论。

**v1–v6 迭代暴露的方法论教训（全部是代码层判定错误，非功能缺陷）**：① 空 catch 是证据杀手（v2 把失败静默吞掉）；②「动作已执行」≠「效果已达成」（切换类必须后置校验，v1 假阳性）；③ 单路径校验失效即全盘无法定论（v3 把成功读成失败）；④ 选择器不得硬编码「会随状态变化的值」（如当前模式名，v3 因此自我失效）；⑤ 选择器不得依赖「会缺失的状态属性」（如 `aria-expanded` 折叠态，v6 因此静默降级 + 误读持久化报成功）。v5（模式）/v6（模型）只修正**上报准确性**（让 `switched` 判定真心反映模式/模型是否真变）。六版完整时间线见 `2026-09-03.md` 工作日志。

---

## 3. 修复设计（v5 模式 / v6 模型）

`QianwenAdapter.pinModel(page)` 专属 override，落盘口径复用基类 `pinModelTrace`/`dbg`/`scanKeywordNodes`，trace 格式与元宝对齐（降级=保持当前模型/模式仍钉；切换结果=成功/降级）：

1. **守卫**：`modelPin` 未配置（无 `optionText`）→ 早返回 `modelPin 未配置 → 跳过`（前向兼容默认形态，零 DOM 副作用）。
2. **模型钉选（可选，v6 效果驱动候选链）**：候选 `div[class*="cursor-pointer"]:has-text("Qwen")` → `div[aria-expanded]:has-text("Qwen")` → `div:has-text("Qwen")`，**点候选 → 是否展开出 `div.group.bg-capsule` 面板 → 采用**（去 `aria-expanded` 依赖）；命中 `div.group.bg-capsule:has-text(模型名)` → 点击；找不到 → `degraded=true`（保持当前模型、不抛错）。**后置校验 M**：点后读回顶部模型触发器文本，确认真的含目标模型名（`modelSwitched`），否则 `degraded=true`。
3. **模式钉选（optionText=快速/思考研究，v5 效果驱动候选链）**：底部胶囊 → `role=menu` → `div[role=menuitemcheckbox]:has-text(optionText)`。
   - **已是目标模式** → `当前已是「optionText」→ 跳过`（不再 30s 空等）。
   - **v5 效果驱动触发器链**：可见性检查（排除宽 0 隐藏按钮）+ 「点它能展开出 menuitemcheckbox 才采用」。
   - **后置校验 A/B/C**（均失败落盘）：A=触发器按钮文本点击前后对比；B=重新展开读 `data-state="checked"`（2 次重试）；C=localStorage `input-capsule-*` 模式配置（仅佐证，不可单独判定）。
   - `switched = B.includes(optionText) || A.includes(optionText)`。
4. **三态判定**：降级（前向兼容）/ 成功 / 未生效（仅真 bug 才报未生效）。

基类放宽：`pinModel` / `pinModelTrace` 两处 `private→protected`（零逻辑变更），使千问可 override；其余 6 家 provider 不重写、继承行为不变。`scanKeywordNodes` 经全量 grep 核验千问未引用，保持 `private` 不动，进一步缩小影响面。

---

## 4. 当前代码状态（已提交 9297ae6，TSC_EXIT=0）

| 文件 | 改动 | 状态 |
|---|---|---|
| `src/providers/BaseWebChatAdapter.ts` | 2 处 `private→protected`（pinModel / pinModelTrace；scanKeywordNodes 经核验千问未引用、保持 private），零逻辑变更 | 已提交 9297ae6（`TSC_EXIT=0`） |
| `src/providers/qianwen.ts` | 新增 `pinModel` override（v6：模型效果驱动候选链 + 后置校验 M + 模式后置校验 A/B/C）+ `import type { Page }`；`CONFIG.modelPin = { optionText: '快速' }`（出厂默认钉快速，模型不钉） | 已提交 9297ae6（`TSC_EXIT=0`，约 +270 行） |

> 已提交 `9297ae6`（review-first：经 Claude 逐字核验 `git show` 后由 Silver 签字推送）。`qianwen.ts` 始终回到出厂默认（探针脚本自动注入 modelPin 并在收尾必还原）。

### 4.1 审查追加修复（Claude 复核抓出，本收口范围内收紧）

| 位置 | 改动 | 性质 |
|---|---|---|
| `BaseWebChatAdapter.ts` pinModel / pinModelTrace | 原拟 3 处 `private→protected`（含 `scanKeywordNodes`）→ 经全量 grep 核验千问未引用 `scanKeywordNodes`，回退为 `private` | 影响面收紧（3→2 行） |
| 其余 6 家 provider | 基类放宽后继承行为不变，字节级未改基类 body | 零行为变化 |

两处合计 +2 行（`protected` 关键字替换 `private`），`tsc --noEmit` → `TSC_EXIT=0`。

---

## 5. 验收矩阵（四轮复跑，2026-09-03 收官）

### 5.1 原始材料缺口与弥补口径

baseline / a2 / m1 三轮由 Silver 在本机 headed（带显示器）执行，命令 `reprobe-qianwen.bat <场景>`，每轮**提示词全新唯一、互不复用**（m1 用 "In two or three sentences, explain why ice floats on water..."）。

> 注：a5 降级路径（早期实测 `model:'不存在X' → 降级(前向兼容)` 语义正确）**尚未在 v6 code 下补跑**，属低风险完整性补全（见 §6 P2 #5），不阻塞本次收口。

### 5.2 四轮结果（带时间戳原始日志，未删行）

| 场景 | 注入配置 | 关键取证链 | 末行 trace | 结果 |
|---|---|---|---|---|
| **baseline** | 出厂默认（无 modelPin 注入，CONFIG 自带 `{ optionText: '快速' }`） | `千问.未指定 model → 跳过模型切换，直接钉模式` → `诊断.触发器候选 button[class*="rounded-full"][class*="h-8"] rect=80x32 点击后menuitemcheckbox=2` → 菜单展开 `当前选中模式=快速` → `当前已是「快速」→ 跳过` | `切换结果=成功 当前=快速` | ✅ |
| **a2** | `optionText:'思考研究'`（无 model） | `未指定 model → 跳过模型切换` → `采用触发器选择器=button[class*="rounded-full"][class*="h-8"]` → `模式选项「思考研究」count=1` 已点 → `后置校验A 触发器文本=思考研究` / `后置校验B 实际模式=思考研究` / `后置校验C localStorage modeId:expertMode activeLabel:思考研究` | `切换结果=成功 当前=思考研究` | ✅ |
| **m1** | `model:'Qwen3.6-Flash', optionText:'快速'` | `目标模型=Qwen3.6-Flash` → `模型触发器候选 ... 点击后bg-capsule=3` → `模型选项「Qwen3.6-Flash」count=1` 已点击 → `后置校验M 实际模型=Qwen3.6-Flash 期望=Qwen3.6-Flash 生效=true` → 模式 `当前已是「快速」→ 跳过` | `切换结果=成功 当前模式=快速 当前模型=Qwen3.6-Flash` | ✅ |

**日志体量**：baseline = 12 行、a2 = 17 行、m1 = 17 行（均带 UTC+8 时间戳，原文见 `data/debug/model-pin.{baseline,a2,m1}.log`）。

### 5.3 baseline 「快速」生效的因果链（重要，勿误读）

baseline 轮无 `modelPin` **注入** → `pinModel` 进入 `mp?.optionText` 守卫，因出厂 `CONFIG.modelPin={optionText:'快速'}` 使 `optionText` 存在 → **不是** early-return，而是走模式钉选；菜单展开后 `当前选中模式=快速` 已等于 `optionText` → `当前已是「快速」→ 跳过` → 末行 `切换结果=成功 当前=快速`。

→ 这证明**出厂默认钉「快速」确实生效**（会话停在快速模式，无 DOM 副作用去切别的模式），且**零钉选副作用**（不强制切模型、不抛错）。

> 注：元宝 baseline 0 字节的同源解读订正属**独立任务**，不挂在本收口下（见 §6 GUI 末注 + decisions-log §21 末句）。

### 5.4 审查发现的缺陷与修复（Claude 抓出 → 收紧 → 复验）

Claude 在核验工作树 diff 时指出：原 `private→protected` 拟放宽 3 处（含 `scanKeywordNodes`），但 `scanKeywordNodes` 经全量 grep 核验**千问未引用**，放宽属不必要、扩大影响面。已回退为 `private`，影响面从 3 行收紧为 2 行（pinModel / pinModelTrace），其余 6 家继承行为零变化。该收紧经 `tsc --noEmit` 验证 `TSC_EXIT=0`。

### 5.5 状态陷阱（后续复跑必读）

千问模式胶囊 `button[class*="rounded-full"][class*="h-8"]` 在**菜单已展开时** `aria-expanded=true`；若上一轮停在目标模式，本轮命中后会因 `当前已是「optionText」→ 跳过` 早返回。故每轮复跑前**必须先确认当前模式**（与元宝 §5.5 同理）。本轮顺序链：m1(快速+Qwen3.6-Flash 切换) → a2(思考研究) → baseline(快速默认)；a2 在 m1 之后，m1 末态=快速，a2 注入思考研究→切实切换，验证有效。

---

## 6. 未决事项（带验收条件）

**已全部闭环（原 P0 两项）：**
1. ~~模型切换成功路径真机验证~~ → 用 m1（Qwen3.6-Flash）真机闭环，后置校验 M 读回 Qwen3.6-Flash=期望（M 读回成功为自包含硬事实）；「真实切换（非误读持久化）」依据 model-pin.log L205/L219 跨文件推断（m1 前 17 分钟当前模型仍为 Qwen3.8-Max 且无介入操作），强度低于 A/B/C。
2. ~~v5/v6 确认运行~~ → a2（模式，A/B/C 全过）+ m1（模型，M 通过）+ baseline（默认快速生效）三轮均 Silver 本机 headed 跑通，429 已于 2026-09-03 14:22:41 UTC+8 解除。

**P1（非阻塞，整洁度待办，不在本次收口范围）：**
3. **诊断代码残留**：override 内 `TRIG_SELS` dump / `trigAttrs` / `btnDump` / `menuDump` / `optInfo` 等取证脚手架仍在，best-effort 不报错但可读性差，留后续独立任务清理。
4. **已 push**：本任务已于 2026-09-03 随 commit `9297ae6` 提交，经 Claude 逐字核验 `git show` 后由 Silver 签字推送；推送后由 Silver 自有 GitHub MCP 独立核验（类比 §20）。

**P2（证据完整性待办，非阻塞）：**
5. **a5 降级路径 v6-code 下补跑**：早期验证轮实测 `model:'不存在X' → 降级(前向兼容) 模型未切换(保持当前)；模式钉选=思考研究 生效=true`，语义正确；建议在 v6 代码下重跑一次以与 a2/m1/baseline 同基线（低风险的完整性补全，非阻塞）。
6. **《千问模型及模式切换结构报告》§8 #4 补证**：模式切换是否真改 SSE 的 `model`/`modeId` 仍未抓包，不影响内容完整性，留作已知开放项。

**GUI（独立任务，千问收口后启动）：**
7. **千问 + 元宝统一 modelPin GUI 下拉改造**（千问值=快速；元宝值=快速回答，因标签体系不同需各自处理）：用户已明确"千问做完即合并 GUI"，类比 #161，独立建造、独立验证。

---

## 7. 验证计划（执行结果）

1. ✅ 清 `qianwen.ts` 硬编码 + 出厂默认钉「快速」（`CONFIG.modelPin = { optionText: '快速' }`）。
2. ✅ 基类 2 行 `private→protected` 放宽（pinModel / pinModelTrace；scanKeywordNodes 经核验未用、保持 private）。
3. ✅ 模式切换真机闭环（a2，后置校验 A/B/C 全过）。
4. ✅ 模型切换真机闭环（m1 → Qwen3.6-Flash，后置校验 M 读回成功）。
5. ✅ 出厂默认闭环（baseline，`切换结果=成功 当前=快速`）。
6. ✅ 模式"默认固定"已落定：钉「快速」。
7. ⏸ GUI 千问 + 元宝统一下拉改造（千问收口后启动）。
8. 🔲 a5 降级路径 v6-code 下补跑（低风险完整性补全，非阻塞）。

---

## 8. 文件与证据索引

- **诊断实证 / 行为铁证**：`2026-09-03.md` 工作日志（v1–v6 六轮 + 「已完成思考」行为矩阵 + 9.4s 时间账）。
- **三轮取证（v5/v6 代码下带后置校验闭环）**：`data/debug/model-pin.baseline.log` / `.a2.log` / `.m1.log`（a5 早期降级实测未含在本批，见 §6 P2 #5）。
- **当前代码**：`src/providers/qianwen.ts`（v6 override）、`src/providers/BaseWebChatAdapter.ts`（2 行放宽：pinModel / pinModelTrace）。
- **探针脚本**：`reprobe-qianwen.bat` + `reprobe-qianwen-modelpin.cjs`（自动备份→注入→起 serve→`/run`→**必还原 `qianwen.ts`**，每场景独立日志、独立端口 8790、CRLF 感知注入避免重复 `modelPin` key）。
- **设计决策**：decisions-log §18（元宝两级联动）/ §20（元宝收口）/ §21（本任务收口条目）。
- **GUI 待办**：千问 + 元宝统一 modelPin GUI 下拉框（类比 #161，千问收口后启动）。

---

*报告状态（2026-09-03 收口）：模式切换 ✅ / 模型切换 ✅ / 出厂默认钉快速 ✅ —— 三者均经真机后置校验闭环（a2/m1/baseline）。v6 修复模型触发器 `aria-expanded` 依赖假象已闭环。待办：a5 降级补跑（低风）、诊断清理、GUI 统一改造（千问收口后启动）。*
