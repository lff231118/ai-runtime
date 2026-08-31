# P(-1) 可行性验证 · 本地运行指引

> 目标：在**你本机**（有网 + 已登录账号）跑一遍验证，确认 Runtime 对目标 Provider 真的跑得通，并把 P2 需要的**精确选择器**一次性采集回来。
> 跑完把 `data/verification-results.json` 发回，无需手动整理。

---

## 一、环境准备

| 项 | 说明 | 状态 |
|---|---|---|
| Node.js | ≥ 18（当前 22.22.2 ✅） | 已就绪 |
| 依赖 | `playwright / commander / turndown / tsx / typescript` | 已 `npm install` ✅ |
| **Chromium 浏览器** | 之前安装时跳过了浏览器下载，需单独装一次 | ⚠️ 需执行 |
| 网络 | 能正常访问对应站点（**国产 qwen / deepseek / qianwen / yuanbao 均无需代理**） | 需自备 |
| 账号 | 各站点各需一个能手动登录的账号 | 需自备 |

首次（或换机器）补装浏览器：

```bash
cd /d D:\vscodeworkefile\workbuddy\ai-runtime
npx playwright install chromium
```

---

## 二、怎么跑

```bash
cd /d D:\vscodeworkefile\workbuddy\ai-runtime

# 全跑（支持全部 7 家 Provider）
npm run verify:p-1

# 只跑指定 Provider（逗号多选）
npm run verify:p-1 -- --provider gemini
npm run verify:p-1 -- --provider deepseek,qwen
```

> ⚠️ 注意：npm 要加 `--` 才能把 `--provider` 透传给脚本，否则参数会被 npm 吃掉。

**增量合并写入（重要）**：结果写入 `data/verification-results.json` 时，是按 `provider` 字段做**覆盖合并**的——你只跑 `gemini`，只会替换 JSON 里 `gemini` 那一条，已验证的 `chatgpt` / `claude` / `qwen` / `deepseek` 不会被冲掉。所以随时可以「只补跑没验证好的那一个」。

> ⚠️ 运行时**不要最小化/遮挡**浏览器窗口，部分站点对后台/失焦页面会降权或暂停渲染，影响粘贴与生成判定。

---

## 三、采集方式：已从「手工」升级为「自动扫描 + 确认」

旧版指引让你用 DevTools 右键复制 selector——**现在不用了**。脚本会：

1. 自动发一条测试消息（如「请写一段大约 200 字的中文短文」）
2. 用 Playwright 的 `locator` + 关键词正则，**自动扫描**候选元素
3. 把猜到的 selector + 回复文本预览**打印出来**
4. 你只需**肉眼 y/n 确认一眼**即可；确认失败或扫描落空时，才回退到手工填

### 自动扫描的命中规则（了解即可，便于排查）
- **停止按钮（信号 A）**：轮询 `button[aria-label*="stop"/"停止"/"abort"/"generating" i]` + `data-testid` 变体；命中后 `pickStop` 会**过滤掉**「更多 / 设置 / 管理 / 功能 / authenticator」之类误匹配，剩余按 **label 最短优先**（真正的停止按钮文案很短）。
- **复制按钮**：待回复完成（最长 90s）后扫描 `copy`/`复制` 按钮；**排除**「Copy prompt / 复制提问 / user / query」，优先取**最后一个**（回复区的复制按钮在消息流末尾）。
- **回复容器**：从复制按钮出发，取**真正包含该复制按钮**的最小语义容器；并做 `contains` 校验，防止抓到别的 `role="article"` 实例（见第四节 bug 说明）。纯 tag（如 `chat-app` / `article`）会被判过宽、**强制走手工回填**。

---

## 四、你要做什么（交互流程）

1. 脚本打开**可见浏览器（headed）**，你**手动登录**目标站点
2. 自动测试**模拟粘贴**：往输入框插入探针文本并回读，自动判定 `pasteWorks` 和 `inputType`
3. 自动发送测试消息，等待回复完成
4. 自动扫描三个选择器，打印候选值 + 回复预览
5. 终端问你 `确认以上选择器？[y/n]`
   - 选 `y`：采用全部；未命中的项会让你补一次手工输入（可回车跳过）
   - 选 `n`：整段回退到手工采集流程
6. 切下一个 Provider，最后自动**增量合并**写入 JSON

> 关键提醒：**不要无脑回车放行**。自动扫描偶有假阳性（尤其容器），确认时**扫一眼三个值**，容器若为「空」或明显不对，直接回车留空即可——空容器是允许的（见第五节）。

---

## 五、手动采集技巧（自动失败 / 你想更稳时）

### 1. 容器可选，留空完全 OK
如果自动扫描抓不到回复容器（DeepSeek / Gemini 这类用自定义元素或动态 class 的站点常见），**直接在确认提示里回车留空**。Runtime 会改为「信号 B（容器 DOM 监控）+ 复制按钮剪贴板提取」，不依赖容器也能工作。

### 2. 复制按钮没有稳定属性时：用 SVG 图标路径定位（强烈推荐）
很多站点复制按钮只有图标、**没有** `data-testid` / `aria-label`。此时用图标 `<path>` 的 `d` 数据定位，它通常是**常量**，比任何 class 都稳：

```
# DevTools 里点开复制按钮 → 找到 <svg><path d="M6.14929 4.02032..."></svg>
# 取 d 的前一小段作为前缀匹配：
div[role="button"]:has(path[d^="M6.14929 4.02032"])
```

> 这是 DeepSeek 的实际可用选择器，已验证。

### 3. 常见属性的「坑」
- **Gemini 用 `data-test-id`（带连字符）**，不是 `data-testid`。复制按钮是 `[data-test-id="copy-button"]`。
- 优先用 `data-testid` / `aria-label` 这类稳定属性；避免每次构建都变的自动 hash class（如 `class="x1a2b3c"`）。
- 若只有一长串 class selector，也先记下来，我们再决定要不要换成更稳的属性。

### 4. 怎么用 DevTools 复制 selector
1. 页面右键目标元素 → 「检查」打开 DevTools Elements 面板
2. 在对应 DOM 节点上右键 → Copy → **Copy selector**
3. 贴到终端提示里（自动扫描已多数情况免去这步）

---

## 六、要在哪几个 Provider 上测

脚本**动态支持全部 7 家**：`chatgpt` / `claude` / `gemini` / `qwen`（通义千问）/ `deepseek` / `qianwen`（千问国内版）/ `yuanbao`（腾讯元宝）——通过 `--provider` 指定，不再硬编码 5 个（早期 `feasibility.ts` 确为 5 家硬编码，现已改为读取 `TARGETS` 数组覆盖全部 7 家）。

| Provider | 是否需要代理 | 备注 |
|---|---|---|
| chatgpt | 视网络 | 反检测较强 |
| claude | 视网络 | 反检测较强 |
| gemini | 视网络 | 用 Google 账号，容器定位难（可留空） |
| **qwen** | **无需** | 国产，易测 |
| **deepseek** | **无需** | 国产，易测；复制按钮用 `:has(path...)` 技巧 |
| **qianwen** | **无需** | 国产（千问国内版双域名），易测；注意 ≠ qwen |
| **yuanbao** | **无需** | 国产（腾讯元宝），易测；`[](@replace=N)` 占位符由代码 strip |

每个都要确认这三件事，任一不过关在 `notes` 里记下：
1. **反检测**：能否稳定登录、不被风控/验证码拦截？
2. **模拟粘贴**：contenteditable 输入框能否正常接收 `CDP Input.insertText`？（`pasteWorks` 脚本自动判定）
3. **信号 A**：能否拿到「停止生成」按钮的精确选择器？（决定能否用信号 A；拿不到也能靠信号 B 兜底）

---

## 七、产出与回传

跑完脚本自动生成 / 增量更新：

```
ai-runtime/data/verification-results.json
```

把这个文件发回即可。开发者会据此：
- 回填 / 修正各 `Adapter` 的 `CONFIG`（输入框 / 信号 A / 复制按钮 / 回复容器）
- 据 `notes` 处理反检测 / 假完成态 / 多轮渲染等已知坑

> 已回填完成的 Provider（截至本文档版本）：`chatgpt` `claude` `qwen` 全选择器就绪；`gemini` `deepseek` 已回填 copy+container、stop 留空（靠信号 B）。

---

## 八、常见问题

- **Q：能只测其中一个吗？**
  A：能。`npm run verify:p-1 -- --provider gemini`。增量的，不冲掉其他。
- **Q：容器自动抓到 `chat-app` / `article` 这种，能直接用吗？**
  A：不能，太宽泛等于没定位。脚本已强制判空走手工；你直接在确认时回车留空即可。
- **Q：确认时我直接回车会不会存进垃圾值？**
  A：不会。回车 = 采用扫描结果（若扫描为空就是空，空容器被允许）；只有你**手动输入**了值才会写进非空前缀。之前版本有过「格式对但内容错」的假阳性 bug，现已加 `contains` 校验拦截。
- **Q：qwen 之前 `pasteWorks=false` 怎么办？**
  A：多半是输入框猜测选择器命中了页面里第一个 contenteditable（非真正输入框）。端到端试跑时若粘贴失败，把输入框精确选择器发我回填 `inputSelector` 即可。
- **Q：需要我开着代理吗？**
  A：国产 qwen / deepseek 不需要；chatgpt / claude / gemini 按你本机网络情况自行决定。
