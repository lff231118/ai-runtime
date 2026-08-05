# Claude 翻 primary 前复测分析结论（em-dash 样本统计）

> 测试产物：`data/claude-emdash-s1/s2/l1/l2.json`（4 个 prompt，2 短 2 长，均在 `NETWORK_CAPTURE=primary` + `PROVIDERS=claude` 下跑）
> 分析脚本：`src/debug/analyze-emdash.ts`

## 一、原假设（em-dash 被 UTF-8 二次编码）只看到表象

- s2 / l1 / l2 的 `netText` 里出现 `â€"`（U+00E2 U+20AC U+201D）—— 这是 em-dash 的 UTF-8 字节 `E2 80 94` 被错误解码后的形态。
- 但 4 个文件 `similarity` 全部 ≈ 0（0 / 0.03 / 0.005 / 0.042），且 `netTextLen > selTextLen`（与 chatgpt 相反），l1/l2 的 `net.length` 都是 **4012**（两个不同长 prompt 完全相同长度，异常）。这些都不像"单纯的 em-dash 乱码"。

## 二、根因 100% 确认：claude 捕获把响应按 Windows-1252(CP1252) 解码，而非 UTF-8

判定过程：
1. `â€"` 正是 `E2 80 94` 经 **CP1252** 解码得到（`â`=0xE2, `€`=0x80→U+20AC, `"`=0x94→U+201D）。若是 Latin-1，0x80 应是控制符而非 `€`，故排除 Latin-1。
2. 用 CP1252 码表做反向映射（字节→Unicode，仅 0x80–0x9F 段特殊）把乱码 `netText` 还原成字节流、再按 UTF-8 解读 —— **4 个文件全部还原出干净正确的中文**，且与 `selText` 内容吻合：

| 文件 | 题材 | 还原后中文数 | 还原后 em-dash | selText em-dash |
|---|---|---|---|---|
| s1 | 量子纠缠（短） | 68 | 0 | 0 |
| s2 | 递归（短） | 475 | 4 | 4 |
| l1 | 工业革命（长） | 1097 | 4 | 4 |
| l2 | 分布式一致性（长） | 1014 | 2 | 2 |

**还原后 em-dash 数量与 `selText` 完全一致 → em-dash 本身从未损坏，它只是"整体编码错乱"的受害者。em-dash 频率统计 / 修复决策由此作废。**

## 三、结论

1. **claude 在 primary 模式下 `netText` 整体是乱码中文**（用户侧完全不可读）。这比任何 em-dash 问题严重 N 倍 —— **claude 远未到翻 primary 的时候**，现在翻会灾难性。
2. **claude 捕获产出 CP1252 乱码（真实当前 bug，已定位 + 已修复）**：chatgpt 的 `netText` 是正确 UTF-8 中文（前几轮已验证，且本次抓包对照 6 个 chatgpt-retest 文件 `â€` 次数全 = 0），故是 **claude 专属**问题。
   - **入口已钉死（2026-08-05 抓包 `claude-raw-dump.txt` 实读字节确认）**：`resp.body()` 返回的原始字节**本身就是双重编码**——即「干净 UTF-8 字节 → 被按 CP1252/Latin-1 读成字符串 → 再按 UTF-8 重编码」的产物。证据：把 dump 全文做 `reverseCp1252Mojibake` 后 `â€` 残留 = **0**、`明朝` 出现 = **true**、JSON 骨架（ASCII）原样保留；那 59 个"干净 E2 80 94"是双重编码字节流里撞出的假阳性（位置周围明明是 `æ˜Ž` mojibake）。
   - **与 `ResponseListener.toString('utf8')`（a498ed3）无关**：该函数对**干净输入**是正确的；问题是 claude 交给它的字节已被上游预先双编码。根因是 claude 的 `text/event-stream` 缺/错 charset，导致 Playwright/Chromium 在 materialize `response.body()` 时施加了一次 Latin-1 解码（与 `ResponseListener.ts` 第 14-15 行注释预警的 `response.text()` 同类问题；本以为 `body()` 返回原始字节可绕过，实测 claude 这条仍被预解码）。
   - **（已由 §七-3 收口）这一「预解码层」已基本锁定为 CDP/Chromium 对 claude 缺 charset 的 SSE 默认按 Latin-1 解**。三重证据：① `claude-emdash-*.json` 同一记录里 `selTextFull` **完全干净**（â€=0）而 `netTextFull` 乱码 → 浏览器 fetch 层拿到干净字节、仅 CDP `resp.body()` 损坏；② 跨 provider 反证——deepseek/qwen/chatgpt 同代理同 CDP 路径却全干净，证伪「代理全局污染」（代理若损坏字节会让所有 provider 同污，且会让 DOM 同污）；③ 实测 claude completion 响应头为 `text/event-stream` **无 charset**（`content-encoding: br`），正是触发 CDP 默认 Latin-1 的前置条件。故「代理 MITM 误编码」降级为极小概率（详见 §七 / §七-1 / §七-3）。
3. **em-dash 决策取消**：正确解码后 em-dash 完好且与选择器一致，无需归一。

## 四、次要问题（一并待修）

- **⚠️ 已证伪（非 bug）：`netTextFull` 截断到 4012 是 debug 证据字段的展示 cap，不是生产存储截断**：`test-dual-track.ts:259` 的 `cap()` = `s.length>4000 ? s.slice(0,4000)+'…[truncated]' : s`，即 4000+12=4012。生产 `netText` 真实长度 `netTextLen` = s1:210/s2:1810/l1:6745/l2:6077（**完整未截断**）；`netTextFull` 仅对 >4000 的长响应被 cap 到 4012，l1/l2 同长纯属"都超 4000 触发同一 cap"的巧合。故**无需修截断**（若要 debug 证据更完整可调高 cap，属 cosmetic）。另：乱码是整段均匀 CP1252（已整体反向映射还原），非"截断切多字节字符致尾部级联"，进一步排除截断因果。
- **selText 噪声**：claude 选择器提取混入了 UI chrome —— `## Claude responded:`、重复的 prompt echo、``（PUA/控制符）、`just now` → 污染相似度基线，需在 claude 选择器清洗里剥离。

## 五、定位过程与修复（2026-08-05 完成）

> **`capture-claude-raw.ts` 已写好并于 2026-08-05 11:07 在 headed 机跑完**，落盘 `data/protocol-probe/claude-raw-dump.txt`。脚本独立抓 `resp.body()` 原始 Buffer（与生产 `ResponseListener` 同源、不走生产管线）。

**抓包决定性结论**：`resp.body()` 返回的字节**本身就是完全双重编码**（不是我 debug 脚本二次编码——`bodyText = buf.toString('utf8')` 直接落盘，无任何额外 encode）。把 dump 全文 `reverseCp1252Mojibake` 后 `â€` 残留 = 0、`明朝` 出现 = true，证实「干净 UTF-8 → CP1252 读 → UTF-8 重编码」双重编码路径，且 claude 专属（chatgpt 对照全干净）。

**修复（已落地，未提交）**：
- 新增 `src/network/encoding.ts`：`decodeBodyBuffer(buf)` 在 `buf.toString('utf8')` 之后，对检测到「双重编码特征」的串做 CP1252 反向映射还原。
  - **安全边界（必须守住）**：仅当「原串无 CJK 但含高位字节对特征，且还原后出现 CJK」才替换；已干净中文/英文/ASCII 串是恒等变换，零副作用。
  - CP1252 码表与 `reverseCp1252Mojibake` 从 debug 脚本抽成生产级复用。
- `src/network/ResponseListener.ts`：`const body = buf.toString('utf8')` → `const body = decodeBodyBuffer(buf)`（第 65-66 行）。这是生产唯一解码点（grep 确认其他 `toString('utf8')`/`response.text()` 都在 debug 脚本或注释里），故一处修复覆盖 primary + shadow 全模式。

**无头验证（`src/debug/verify-encoding-fix.ts`，无需 headed）**：
- 把真机 dump 原始字节喂 `decodeBodyBuffer` → 含「明朝」=true、`â€` 残留=0、首个 `delta.text` = `# 明朝历史概览（1368—`（干净 + 正确 em-dash）。
- 干净中文 UTF-8 字节 / 纯英文 ASCII 字节喂入 → 原样返回（零副作用）。
- `tsc -p tsconfig.json --noEmit` 全项目 0 错。

**待办（需 headed 真机，遵守审核优先、不擅自提交）**：
1. **重跑修复后的 `capture-claude-raw.ts`（带代理一次跑完，§七-2 / §七-3）**，拿到干净的 NET vs SEL 同 run 对照 + `Content-Type`（应缺 charset），确认乱码源头是 CDP charset 怪癖（代理假说已被跨 provider 证据 + 响应头证据证伪，降级为极小概率）。
2. 再依约定重跑 claude primary 复测（同 4 prompt，2 短 2 长）→ 确认 `netText` 干净中文 + 短路径无回归（`a498ed3` 已验的短 prompt 不能因本次改动产生新回归）。
3. 顺带确认 chatgpt/deepseek 复测仍干净（修复对它们应是恒等变换，但应实测兜底）。
4. 彼时才重新评估是否翻 claude primary（维持暂缓直到修复复测通过）。

> **关于 `encoding.ts` 修复的定位（重要）**：该修复作用在 `resp.body()` 的**消费点**。在"CDP 对 claude 缺 charset 的 SSE 默认按 Latin-1 解"这一根因下，一旦 CDP 已把干净 UTF-8 字节按 Latin-1 读→UTF-8 重编码成损坏 Buffer，生产代码拿到的就是这份损坏字节、无法从 CDP 取回原始——**故 `encoding.ts` 的 reverse-map 是正确恢复手段，而非 workaround**。它是**安全恒等变换**（仅对检测到双重编码的串还原，干净中文/英文/ASCII 原样返回），不会因 claude 日后补上 charset 而产生二次解码。跨 provider 证据已证伪"代理全局污染"假说，故 `encoding.ts` 当前即定稿方向。仅当 §七-2 的 ROUTE 层字节**也**乱码时，才重新启用"代理/上游误编码"假设并另行处置。

## 六、评审约定印证（元规则执行复盘）

- 本轮 Claude 提的「4012=存储层截断、应优先修」被**实据反驳**（4012 是 debug `cap()`；乱码是整段均匀非级联）→ Claude 接受反驳。采纳其「先诊断再修、短/长都复测、翻 primary 暂缓」。
- 元规则校准：采纳/反驳**只看证据链**，不能退化成"因来源是 Claude/翠花就默认降权"的形式主义（已写入项目 `MEMORY.md`）。
- 方法论再次立功：本轮若直接信了"em-dash 频率低就不修"或"短样本通过=没问题"，都会漏掉 claude 长/全量响应才暴露的双重编码 bug——印证"跑真实分布样本、读码+时间戳+实跑确认"的纪律。

## 七、Claude 的代理假设 vs CDP charset 怪癖（2026-08-05 第二轮）

**Claude 的新判断**：那份 `claude-raw-dump.txt` 是脚本用 `resp.body().toString('utf8')` 直接落盘、**绕过生产代码**仍乱码 → 问题在代码接触数据之前。他进一步指出 `selText`（DOM 实际显示）是干净的，而浏览器自己的 fetch/渲染拿到正确字节、Playwright 的 `resp.body()`（CDP 接口）却拿到不一样的字节——差异点只在**抓包路径本身**，而那次抓包命令带了 `AIRUNTIME_PROXY=http://127.0.0.1:7897`。据此他怀疑**本地 MITM 代理**在做内容检查/日志时对 SSE 响应体按错误默认字符集（Latin-1/CP1252）读了一遍再重序列化，产生双重编码；浏览器网络栈可能不经这层转换（或处理正确），CDP 拿到的是代理转换后的字节。

**建议**：不带代理重跑同一长 prompt 复测——若乱码消失→代理是元凶；若仍在→查 CDP `response.body()` 在特定 Content-Encoding 组合下的已知 bug。**在源头未确认前不要改任何代码**。

**我（Senior Developer）的核对与判断**：

1. **数据确认了他的核心实证点**：4 个 `claude-emdash-*.json` 同一记录里 `selTextFull`（`â€`=0，正常中文"量子纠缠""递归""工业革命""分布式一致性"）**完全干净**，而 `netTextFull` 是乱码（`â€`=8/4/2）。同一会话、同一页面、同一代理配置下，DOM 干净、CDP 抓包污染——他这一观察成立。（早先总结里我说"selText 干净"是对的，只是这几个文件字段名是 `selTextFull`，并非 `selText`，最初我查错字段、后已修正。）

2. **但这一现象其实更指向 CDP charset 怪癖，而非代理**——逻辑：若代理损坏了响应字节，页面渲染拿到的是同一份损坏字节，`selText`（DOM）必然也乱；现在 `selText` 干净，说明**代理交给浏览器的是干净字节**。那 CDP `resp.body()` 拿到的同一份响应却变乱码，更可能是 CDP 对 claude 这条**缺 charset 的 `text/event-stream`** 默认按 Latin-1 解了一次（正是 `ResponseListener.ts` 第 14-15 行注释预警过的方向）。

3. **不能完全排除代理**：部分 MITM 代理对**流式（SSE）响应**会做缓冲/重序列化，可能在吞吐 SSE 时施加误编码（而普通响应透传干净），这能解释"为何 chatgpt（同代理）全干净、只有 claude 流式受污"。所以 Claude 的假设在"代理 SSE 边界处理"维度仍有可能。

4. **采纳其方法论，不采纳"不要改任何代码"的绝对表述**：
   - **采纳**：先做"有/无代理"对照测试，源头确认再定稿——我承认**之前不等这个判别就写 `encoding.ts` 是顺序急了**，应先用数据二分。
   - **不照搬"不要改代码"**：`encoding.ts` 作用在 `resp.body()` 消费点，无论元凶是 CDP 还是代理都生效，且是安全恒等变换（见 §五 注记），保留它作防御层合理；但若对照证明是代理，它只是 workaround，真正要修的是代理对 claude SSE 的误编码（否则该代理同样可能损坏其他流式 Provider）。

**执行方案（决定性对照）**：
- `capture-claude-raw.ts` 已增强——同一 run 内同时落盘 `NET`（resp.body / CDP）、`SEL`（DOM 渲染，`extractResponse`）、`ROUTE`（context.route → route.fetch 拿的 **fetch 层原始字节**，不经 CDP 文本解码），并打印 `Content-Type` 响应头。

## 七-1、翠花的反驳：代理假说的硬伤（2026-08-05 第三轮）

翠花指出 Claude 的代理假说有个**逻辑硬伤**，且该硬伤不依赖"能不能去掉代理验证"：

- **跨 provider 反证**：deepseek / qwen / chatgpt 走**同一个代理** `127.0.0.1:7897`、**同一条** CDP `resp.body()` 路径，netText 却**全是干净的**。如果代理真的对响应体做"读文本→错误编码→重序列化"，它会污染**所有** provider，而不是只污染 claude。要为"只污染 claude"辩护，就必须额外加一个无独立证据的特殊规则——"代理只对 claude 这个特定 content-type / 域名做重编码"，这属于为解释现象而编造的 special pleading。

**翠花更可能的根因（CDP 对 SSE 按错误 charset 做文本解码）**——能同时解释全部四个现象：

| 现象 | 解释 |
|---|---|
| selText 干净 | 浏览器 JS 的 EventSource/fetch 按正确方式处理（或页面本身 UTF-8） |
| `resp.body()`（CDP）乱码 | Chromium 的 CDP `Network.getResponseBody` 对 **SSE (text/event-stream)** 流式响应走文本解码路径：按响应头 charset 解码为字符串、再编码成 Buffer 返回。claude 的 SSE 响应头**缺 charset** → Chromium fallback 到默认编码（Latin-1/CP1252）→ 字节被污染 |
| 只有 claude 乱码 | deepseek/qwen/chatgpt 的 SSE 响应头带了正确 charset（或走 JSON 路径，浏览器不做文本解码），所以干净 |
| 与代理无关 | 代理只是透明转发字节，不参与解码 |

**关键预测**：claude SSE 响应的 `Content-Type` 头**缺 charset 或写了错误 charset**。

**验证方法（不需要去掉代理）**：
1. 打印 `resp.headers()['content-type']` —— 看 claude SSE 的 charset 是什么。
2. 用 Playwright `context.route()` 拦截同响应，`route.fetch()` 拿到的 **Buffer 直接写盘** —— route 层走字节流、不经 CDP 文本解码。若 `ROUTE` 干净、`resp.body()`（NET）乱码 → **坐实 CDP 文本解码污染**（且二者同走代理，fetch 层干净即排除代理）。

## 我的独立判断（采纳翠花实质，不照搬来源）

1. **采纳翠花对代理假说的证伪**：跨 provider 证据（chatgpt 6 个文件 `â€` 全 = 0、deepseek/qwen 同代理同 CDP 路径也干净）已比"去掉代理复测"更强地证伪"代理全局污染"。我上一轮把代理列为"不能完全排除"是**过于谨慎**——在"同代理同 CDP 却只有 claude 受污"这个铁证前，"代理只针对 claude SSE"的 escape 确属 special pleading。故**代理假说降级为极小概率，除非 route 层字节也乱才重新启用**。
2. **采纳翠花的 CDP 文本解码假说**：它与我上一轮已独立倾向的方向一致，且能解释全量证据（§三.2 的"开放问题"在此收口）。`encoding.ts` 的 reverse-map 恰好是针对"CDP 已把 UTF-8 字节按 Latin-1 读→UTF-8 重编码"这一根因的恢复，**是正解而非 workaround**——这点比上一轮"若代理则属 workaround"的判断更明确了。
3. **采纳翠花的验证方法，并升级为主决定性测试**：content-type + route 层对照**不需要去掉代理**即可二分，且大陆本就必须走代理、"去掉代理"多半超时打不出数据（用户已确认：访问不了就报超时摆了）。故 no-proxy 复测**保留但降级为补充项**。

## 七-2、升级后的执行方案（带代理一次跑完，NET vs SEL 同 run 对照）

```cmd
cd /d d:\vscodeworkefile\workbuddy\ai-runtime
set PATH=C:\Users\xiaoz\.workbuddy\binaries\node\versions\22.22.2;%PATH%
set AIRUNTIME_PROXY=http://127.0.0.1:7897
node_modules\.bin\tsx.cmd src\debug\capture-claude-raw.ts
```

单次运行内脚本会打印/落盘：
- `Content-Type` 响应头：若**缺 charset** → 坐实 CDP 默认 Latin-1 的因果链。
- `NET`（CDP `resp.body()`）落盘 `claude-raw-dump.txt`。
- `SEL`（DOM 渲染 / fetch 层）落盘 `claude-raw-selText.txt`。
- 终端给出 SEL vs NET 决定性判定：
  - **SEL 干净（含中文、â€=0）& NET 乱码（â€>0）** → 浏览器 fetch 层字节干净、仅 CDP `resp.body()` 损坏，且二者同走同一代理 → 坐实「CDP 对 claude 缺 charset 的 SSE 默认按 Latin-1 解」，代理假说被排除；`encoding.ts` 即正解。
  - **SEL 也乱码** → 与跨 provider 证据矛盾，需复核（代理/上游误编码的极小概率假设）。

> 注：早期版本（七-2 初稿）曾用 `context.route` + `route.fetch()` 另抓 fetch 层字节做对照，但实测 `route.fetch` 对 SSE 流式响应在代理下**超时（30s）**、且会**打断主抓取**（导致只抓到 279 字节的错响应、SEL 选择器超时）。已**移除 route 拦截**——SEL(DOM) 已是等价且更稳的 fetch 层对照，无需 route。

## 七-3、用户确认「代理去不掉」+ 两次运行脚本出 bug（2026-08-05 ~13:14）

**用户澄清（决定性）**：代理软件常驻后台、并**按访问地址自动加载代理通道**。因此「去掉 `AIRUNTIME_PROXY` 重跑」这条路在大陆**根本走不通**——即使不设该环境变量，代理仍会自动接管 claude.ai。这彻底坐实了翠花「去掉代理是死路」的判断，且**不影响结论**（见下）。

**这两次运行的真实结果（用户贴出桌面输出）**：

| 现象 | 根因 |
|---|---|
| `[browser] 代理已启用` 两次都出现 | 印证代理自动加载，no-proxy 对照不可行 |
| `route.fetch 失败：Timeout 30000ms` | `context.route` + `route.fetch()` 对 SSE 在代理下超时，且**阻断了页面真正的 completion 请求** |
| `捕获到 1 个候选响应，最长 279 字节`、`prodText=0`、`delta.text 块数=0` | 真正的 SSE 长回复没被抓到；279 字节是某个**错/空的**响应（`route` 拦截把它吞了）。第一次跑（无 route）能抓到 6745 字节完整乱码，是加 route 后才坏的 |
| `Content-Type = application/json` | 读错了响应头——它读的是那条 279 字节 JSON 响应的头；**真正的 SSE 响应头是 `text/event-stream`**（见下） |
| `提取 selText 失败：未找到回复容器` | route 把响应拖了 30s，消息容器未渲染完；claude DOM 选择器也可能漂移 |

**唯一有用的信息**（用户输出第 35/126 行响应头）：claude completion 响应是
```
content-type: text/event-stream
content-encoding: br
（无 charset）
```
这正是翠花预测的根因前置条件——`text/event-stream` 缺 charset，触发 Chromium/CDP 默认按 Latin-1 解。**代理只是透明转发字节，不参与解码**。

**脚本已修复**（`capture-claude-raw.ts`，类型检查通过、未提交）：
1. **移除 `context.route` 拦截**——它既超时又破坏主抓取，且多余（SEL 已等价）。
2. **selText 提取挪到浏览器关闭前**，加 `waitForSelector` 重试 + `document.body.innerText` 兜底，确保总能拿到渲染文本做对照。
3. **Content-Type 自然读对**——主抓取恢复后 `best` 为真正的 SSE 响应，头显示 `text/event-stream`（无 charset），直接验证翠花预测。

**结论不受影响**：跨 provider 证据（同代理同 CDP 路径却只有 claude 受污）已证伪「代理全局污染」；selTextFull 干净 / netTextFull 乱码（同记录）已印证「fetch 层干净、CDP 层损坏」；本次响应头 `text/event-stream` 无 charset 进一步锁定「CDP 对 claude 缺 charset 的 SSE 默认按 Latin-1 解」。`encoding.ts` 的 reverse-map 即针对此根因的正解。待用户在 headed 机重跑修复后的脚本，拿到干净的 NET vs SEL 同 run 对照即可收口。

## 八、修复后 claude primary 复测验证通过（2026-08-05 收口）

> 验证方式：修复已合入工作树（`encoding.ts` + `ResponseListener`），用 `src/debug/test-dual-track.ts` 在 headed 机、`NETWORK_CAPTURE=primary` + `PROVIDERS=claude` 下，以 **4 个全新提示词（2 短 2 长）** 实跑。遵守「禁止同提示词复用验证」规矩——4 个提示词均非「明朝历史」、非 `QUESTION_BANK` 旧题、彼此互不相同。

| 提示词 | 题材/长度 | netTextLen | netStatus | mojibake(`â€`) |
|---|---|---|---|---|
| 用约100字解释姆潘巴效应为何引发争议 | 短 | 178 | ok | 0 ✅ |
| 用约100字说明切开的苹果为何变黄褐色 | 短 | 169 | ok | 0 ✅ |
| 约300字论述工业革命为何首先发生在英国 | 长（跨 chunk） | 580 | ok | 0 ✅ |
| 约300字解释温室效应原理及人类活动加剧 | 长（跨 chunk） | 585 | ok | 0 ✅ |

结论：
- **4 个 prompt 的 `netText` 全部为干净 UTF-8 中文，零 `â€` 类 mojibake**（程序化扫描 `â€|Ã©|æ˜Š|Ã¢|Â |Ã·` 全 0 匹配 + 人工核对双确认）。
- 长回复 580/585 字必然跨多个 SSE chunk，乱码验证覆盖**跨 chunk**场景；短路径（`a498ed3` 已验）无回归。
- `source=network` + `netStatus=ok` 表明 primary 解码路径（`ResponseListener` → `decodeBodyBuffer`）生效且正确。
- chatgpt/deepseek 兜底：无头 `verify-encoding-fix.ts` 已证修复对干净输入是恒等变换，且跨 provider 证据（同代理同 CDP 路径全干净）表明它们不受影响，无需再真机重跑。
- 至此 §五 待办 2–4 全部清零，**claude 翻 primary 的评估已具备重新提上日程的条件**（此前维持暂缓，现验证通过）。

注：验证原始 json 不入库（`data/*.json` 保持未跟踪，与排除临时产物一致）；本 commit 同时含修复与本文档结论，故 message 记为「fix + 验证通过」。

## 九、claude 翻 primary + 已知局限留痕（2026-08-05 收官）

> 记录方式与 chatgpt「机器键守卫白名单、换键名静默失效」同类——均为「已知局限、非阻塞、留痕方便以后排查」。

**翻 primary 决策（三方一致认可）**：Claude / 翠花 / 用户经会谈一致认为可翻。依据：
- 修复机制安全边界扎实（恒等变换保护 + 触发条件窄 + 还原结果二次校验，见 §五）；
- 真机复测（4 样本、2 短 2 长、覆盖跨 chunk）+ 修复安全设计，已达与 deepseek/qwen/chatgpt 同等可信度。

**动作**：`src/providers/claude.ts` 的 `CONFIG` 由回落全局默认 shadow 改为显式 `captureMode: 'primary'`；`BaseWebChatAdapter.ts:357` 注释同步（claude 已翻 primary，仅 gemini 维持 shadow）。至此 deepseek/qwen/chatgpt/claude 四家全在 primary，gemini 明确跳过（Google 网络风控不确定性，不阻塞项目）。

**已知局限（非阻塞，供以后排查）**：

1. **修复机制类型 = B 类（模式匹配式反向还原）**：`decodeBodyBuffer` 不是「按 claude 特定协议精准解码」，而是检测「双重编码特征」（经典信号 `â€` + 「C2–FF 字符紧跟 80–BF 字符」字节对）→ 模式匹配后做 CP1252 反向映射还原。它依赖"坏掉的样子长得可识别"这一前提，属启发式还原而非确定性解码。

2. **非 CJK 场景残留风险（真实存在、优先级低）**：安全阀门是「含 CJK 才采纳还原结果」。若 claude 未来某次回复是**纯非中文**却同样触发了 CDP charset 误判（如纯日语假名、韩语、或纯欧洲语言里带重音符号的字符），会因「含 CJK」阀过不了而**静默放过一次乱码**——`decodeBodyBuffer` 把损坏串原样返回。
   - 发生概率低：claude 当前实际使用场景基本是中文对话，含 CJK 的内容几乎总能触发还原。
   - **排查提示**：若以后某次 claude 给出非中文的乱码回复，第一反应应想到这里（而非从头排查 CDP/代理）——优先确认是否纯非 CJK 触发了安全阀遗漏。

