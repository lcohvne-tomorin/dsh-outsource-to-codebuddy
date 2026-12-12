---
name: codebuddy-delegate
description: 把有明确验收方式的开发任务外包给本机 CodeBuddy，并在隔离 worktree 里自动跑验收命令与评审、必要时返工。任务需要「写清楚验收命令」「仓库有提交」「任务边界清晰」时使用。
---

# 用 codebuddy_delegate 外包任务

把可以独立完成、能用测试/构建验证的开发任务交给本机 CodeBuddy。工具内部会自动返工，你只需要写好任务与验收条件。

## 什么时候用

- 任务边界清楚、能写成一段自洽的要求（新增脚本、补一个小功能、修一个有复现步骤的缺陷）。
- 仓库里有能跑的验收命令（`npm test`、`cargo test`、`pytest` 等），或者你能给出具体命令。
- 目标仓库至少有一个提交（worktree 需要基线）。

不要用它做：需要跨仓库协调的改动、需要人在环里逐步确认的操作、纯探索性重构（没有可判定验收）。

## 调用要点

1. `task` 写三件事：**要做什么、验收怎么判、不要动什么**。例：
   > 在仓库根新增 `scripts/check-env.mjs`，读取 `NODE_ENV`，未设置时退出码 1 并打印 `NODE_ENV missing`。不要修改 `package.json` 与已有脚本。
2. 仓库默认能用 `package.json` 的 `test`/`lint`/`typecheck`/`build` 探测出验收命令；探测不到或要覆盖时，用 `acceptanceCommands: ["npm run test --silent"]` 显式给出。
3. `maxRounds` 默认 3。任务比较大可以给到 4–5；不要无限加，超过说明任务本身该拆。
4. 想换 codebuddy 侧模型时传 `model`（先调 `codebuddy_models` 拿实时列表）。按难度选：
   - 机械改动 / 加文件 / 改文案 → 默认的免费模型；
   - 常规功能、单文件重构 → x0.08–0.13 档（`glm-5.3-flash`、`deepseek-v4.1-flash`、`mimo-v2.6-pro`）；
   - 跨文件改动、要读较多上下文、疑难缺陷 → x0.29–0.5 档（`hy4std`、`step-5`、`deepseek-v4-pro`）；
   - 架构级改动、复杂算法 → x0.69 以上（`glm-5.4`、`kimi-k3.1-pro`、`kimi-k3-1`）。
   倍率只反映计费，质量不是线性的；拿不准时先用标准档，返工两轮还没过就升档。
5. **升档必须先问用户**：目标模型倍率高于插件默认时，工具会返回 `status: needs-confirmation` 且不执行、不扣费。此时用 `ask_user_question` 把「从哪个模型升到哪个、倍率多少、候选里更便宜的选择」讲清楚，用户同意后才带 `userConfirmedUpgrade: true` 重跑；用户不同意就改用更便宜的候选，或换任务拆解方式。`rework-needed` 的结果里也带 `upgrade.candidates`，同样先问再升。

## 看结果

- `status: passed`：验收命令全过且四项评审 ≥ 阈值。工作树默认已删除，改动不在你的工作区里——需要落地就让它保留：把 `keepWorktreeOnSuccess` 设为 `true`，再从返回的 `worktree.path` 里取。
- `usage`：真实用量，来自 CodeBuddy 会话记录（只读解析）。`credit` 是实际扣的积分、`originalCredit` 是不打折原价、`quotaPercent` 是该模型额度已用百分比；缓存命中率 = 命中 /（命中 + 未命中）。`creditRate` 只是模型倍率标签，别拿它当账单。
- `status: rework-needed`：轮数用尽仍未达标，工作树保留在 `worktree.path`，`rounds[].commands[].output` 与 `rounds[].review.issues` 写清了差在哪。
- `status: timeout`：某轮超时，已发 `session/cancel`，现场保留。
- `status: error`：`message` 会给出可执行的修复提示（未安装 CLI、空仓库、非 git 目录等）。

## 验收与评审规则

- 基线检查：开工前先在干净 worktree 上跑一遍验收命令；本来就不通过的命令记为 `baseline-broken`，不参与判定（返回里的 `acceptance.baselineBroken` 会列出来）。**看到 baseline-broken 就说明你的验收命令没覆盖本次改动**，应当改用更贴合任务的命令，而不是让 codebuddy 去改无关文件。
- 验收命令：按 `test → lint → typecheck → build` 顺序全部执行，任一失败即返工，不做评审。
- 评审：`correctness` / `completeness` / `standards` / `regressions` 各 0–10，四项都 ≥ `reviewThreshold`（默认 8）才算通过。
- 返工输入：原任务 + 上轮失败命令输出 + 评审问题 + 改动概览。

## 收尾

- 通过后如保留了工作树：`git -C <repo> worktree remove <path>` 再按需合并分支 `dsh-cb/<runId>`。
- 不要直接在工作树里继续开发；工作树是外包现场，合并要用分支。
