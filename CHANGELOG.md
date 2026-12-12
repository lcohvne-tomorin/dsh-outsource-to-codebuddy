# Changelog

格式参考 Keep a Changelog。版本号遵循项目所有者定下的规则：

| 变更类型 | 递增方式 | 示例 |
| --- | --- | --- |
| 修 bug（行为不变，只是把错的改对） | 补丁号 +0.0.1 | 1.1.0 → 1.1.1 → 1.1.2 |
| 加功能 / 改交互（旧数据仍能用） | 次版本号 +0.1.0，补丁号归零 | 1.1.2 → 1.2.0 |
| 大版本（不兼容改动、架构重构、数据格式变更） | 主版本号 +1，只由项目所有者决定 | 1.x → 2.0.0 |

> **历史重排说明（2026-12-13）**：早期把「加功能」按补丁号发布（0.3.1 基线检查、0.4.1 积分字段），不符合上表。
> 本文件已按规则重排为 0.4.0 / 0.6.0 / 0.7.0 等次版本号；插件为本地私有、无外部依赖，重排不影响使用。

## [0.9.0] — 2026-12-13

### Changed
- **包名统一为 `dsh-outsource-to-codebuddy`**（原 `dsh-codebuddy-delegate`），与 GitHub 仓库名一致；patch 行 id 同步改为 `outsource-to-codebuddy`，client 模块 id 一并更新。升级时需要卸载旧包名再按新包名安装。
- `cordis.patch.yml` 的默认配置改为**可移植**：`command: codebuddy` + `args: ['--acp']`，不再写死某台机器的 `node` 绝对路径；机器专用路径请在自己的 profile patch 层用 id 覆盖。
- 补全 `repository` / `homepage` / `bugs` / `author` 元数据，新增 `.gitignore`。

### Added
- `docs/card.png`、`docs/usage.png` 两张界面截图，供 README 展示。

## [0.8.5] — 2026-12-13

### Added
- `CHANGELOG.md`：补齐 0.1.0 起的完整记录并随包发布。

### Changed
- 版本号按上述规则重排（当前包版本 0.6.5 → 0.8.5），此前把功能项按补丁号发布的条目一并纠正。

## [0.8.4] — 2026-12-12

### Fixed
- 状态卡在**没有调用外包的轮次**也会出现：用户消息在真实数据里是外层 `kind=user` 的节点（不一定有 `data.root`），旧判断永远为假，导致「最近一次外包结果」被后续每一轮复用。
- 归属判断改为按序号：只认「本轮 tail 的 `seq` 之前、且最近一条用户消息之后」的 `codebuddy_delegate` 结果；并只把 tail **之前**的用户消息当本轮起点，避免下一轮的用户消息清空上一轮结果。

## [0.8.3] — 2026-12-12

### Changed
- 卡片归属改用 tail 序号（`anchorSeq` / `root.seq`）判断，弃用 `location.turn`（实测是对象而非数字）。
- 诊断开关 `DEBUG` 关闭，不匹配时渲染 `null`。

## [0.8.2] — 2026-12-12

### Fixed
- 尝试用 `location.turn === props.turn` 做严格匹配（**回归**：两值类型不同，导致所有轮次都不再显示卡片；已在 0.8.3 换方案）。

## [0.8.1] — 2026-12-12

### Fixed
- `upgrade` 字段用 `undefined` 占位会产出非 lossless JSON，工具调用直接失败；改为条件展开。

## [0.8.0] — 2026-12-12

### Added
- **升档闸门**：目标模型倍率高于插件默认模型时，未带 `userConfirmedUpgrade: true` 直接返回 `status: needs-confirmation`，不执行、不扣费，并给出更便宜的候选。
- `rework-needed` 结果附带 `upgrade.candidates`（比当前档更贵、按倍率升序前三个）。
- 配置项 `confirmModelUpgrade`（默认 `true`）。

## [0.7.1] — 2026-12-12

### Fixed
- 积分浮点直出（`1.2500000000000002`）→ 展示前收敛到两位小数。

## [0.7.0] — 2026-12-12

### Added
- 只读工具 `codebuddy_models`：返回本机可用模型、倍率标签、上下文上限、推理支持与插件默认模型。
- 工具描述与技能补充按难度选模型的档位说明。

### Fixed
- **`model` 参数此前只是显示值**：从未调用 `session/set_config_option`，实际一直跑会话默认模型。现在会真正下发，并以会话回报的当前值写入结果 `model`；填错会报错并列出可用 id。

## [0.6.0] — 2026-12-12

### Added
- 从会话记录读取服务端计费字段：`credit`（实扣积分）、`original_credit`（原价）、`quota.percent`（模型额度用量）与重置时间。
- 卡片显示「使用积分 N 积分（原价 M）」与「额度用量 X%」。

## [0.5.0] — 2026-12-12

### Added
- 真实用量采集：只读解析 `~/.codebuddy/projects/<编码目录>/<sessionId>.jsonl` 的 `providerData.rawUsage`，按字节偏移增量汇总 token 与缓存命中，半行 JSON 不计入也不推进偏移。
- 卡片显示真实 Token 消耗与缓存命中率。

## [0.4.0] — 2026-12-12

### Added
- **基线检查**：开工前在干净 worktree 上先跑一遍验收命令，本来就不通过的命令记为 `baseline-broken`、不参与判定，避免逼 CodeBuddy 去改无关文件。
- 配置项 `baselineCheck`（默认 `true`），结果与卡片展示 `baselineBroken`。

### Changed
- 默认模型改为 `hy4flash-free`（免费档）。

## [0.3.0] — 2026-12-11

### Changed
- 状态卡从工具折叠组内（`tool.call.toolview`）迁到本轮回复末尾（`conversation.chat.turnTail`），不再与「已调用工具」混排。

## [0.2.2] — 2026-12-11

### Fixed
- client 半在 `slots` 服务就绪前执行会静默放弃注册；改为声明 `inject: ['slots']` 并去掉静默失败分支。

## [0.2.1] — 2026-12-11

### Fixed
- `dsh.client.inject` 指向本机不存在的 `@deepseek-ai/dsh-client-runtime`，该行永远等待注入、client 半从未激活（「看不到卡片」的真因）。改为 `inject: []` + `immediately: true`。

## [0.2.0] — 2026-12-11

### Added
- client 半首次发布：对话流状态卡（状态徽标、六项指标、每轮验收与评审明细）。
- `package.json` 增加 `./client` 导出与 `dsh.client` 段。

## [0.1.0] — 2026-12-11

### Added
- 首个可用闭环：`codebuddy_delegate` 工具、自写最小 ACP 客户端（stdio NDJSON）、git worktree 隔离、验收命令探测与执行、四维 LLM 评审、默认 3 轮自动返工。
- 同仓库串行队列、单轮超时、worktree 失败保留／成功回收。
- 启动前自检（可执行文件、ACP 握手）与失败路径的明确报错。
