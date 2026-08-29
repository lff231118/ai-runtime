# 占位符剔除落地 + 仓库恢复收口（2026-08-29）

## 做了什么
- **合并**：把审核通过的 `review/placeholder-strip`（commit `1345f61`，Claude 基于真实 diff 核实通过）**快进**合并进 `master`，并推送到 GitHub。本地与远程 `master` 现已同步于 `1345f61`，工作树跟踪文件干净（仅余未跟踪文件）。
- **修复了前一轮的 git 事故残留**：之前强行 `checkout` 一度把本地仓库 `.git` 弄坏、并冲掉 3 个未提交改动；已用干净克隆的 `.git` 替换恢复，改动从 `/tmp/phbak` 回溯，最终无数据丢失。
- **修正项目记忆**：把 `MEMORY.md` 里「本仓库 checkout 清空索引」从「铁律」降级为「沙箱实测、待本机核实」——因为最小空仓库未复现，更像仓库状态/沙箱环境特性而非仓库铁律；并写入「git 异常先停手问用户、绝不连环自救」的硬规矩。

## 关键决策
- 合并采用 `git update-ref refs/heads/master <SHA>` 快进，**全程不碰 `git checkout`**，规避此前出现的索引清空异常。
- 占位符剔除逻辑（千问 `[(doc_common_card_N)]` + 元宝 `[](@replace=N)`）已在 `src/network/protocols.ts` 作为 `postProcess` 落地（`stripArtifactReferenceTokens`），文档（`agent-integration-guide.md` §9、`decisions-log.md` §14.1）同步。

## 待办 / 注意
- **元宝翻 primary**：硬前置（extractor strip）现已满足，可启动单独真机评估（本次未翻转）。
- **MEMORY.md 结论仍待本机核实**：那条 git 异常是否在本机（用户日常环境）复现，建议后续在真实 git 环境单独试一次再决定是否长期规避。
- 临时克隆与备份在 `/tmp`，不影响仓库；如需清理可告知。
