# dsh-outsource-to-codebuddy

把开发任务外包给本机 **CodeBuddy**（ACP over stdio），在隔离的 git worktree 里执行；每轮结束跑仓库自己的验收命令，再让评审模型按四项打分，不达标就带着失败输出和评审意见自动返工，默认 3 轮。

## 它做什么

1. 从目标仓库开一个临时 worktree（分支 `dsh-cb/<时间戳>`），codebuddy 只在里面动文件。
2. 通过 ACP（`codebuddy --acp`）拉起一个会话，把任务发过去；工具调用/写文件等权限请求在工作树内自动放行。
3. 每轮结束：
   - 跑验收命令（探测 `package.json` 的 `test`/`lint`/`typecheck`/`build`，或 Cargo/Go/pytest 默认命令；也可在调用时显式指定）；
   - **基线检查**：开工前先在干净 worktree 上跑一遍；本来就不通过的命令记为 `baseline-broken`，不参与判定（否则会逼 codebuddy 去改与任务无关的文件），也不计入返工；
   - 命令全过后调用评审模型，按 `correctness`/`completeness`/`standards`/`regressions` 各 0–10 打分，四项均 ≥ 阈值（默认 8）才算通过。
4. 未通过时把「原任务 + 失败命令输出 + 评审意见 + 改动概览」作为下一轮输入继续；超过轮数上限停下，返回 `rework-needed` 并**保留工作树**供人检查。
5. 通过时按配置删除工作树与分支（`keepWorktreeOnSuccess: false` 时）。

## 工具契约

工具名：`codebuddy_delegate`

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `task` | string（必填） | 完整任务描述，含验收要求 |
| `cwd` | string | 目标仓库内路径，默认当前工作目录 |
| `acceptanceCommands` | string[] | 覆盖自动探测的验收命令 |
| `maxRounds` | integer | 最多轮数，默认取配置（3） |
| `model` | string | codebuddy 侧模型 id（先调 `codebuddy_models` 取可用列表）。留空或 `default` 用插件配置的默认模型。**真的会下发**（走 `session/set_config_option`），填错会报错并列出可用模型 |
| `userConfirmedUpgrade` | boolean | 用户已明确同意这次升档时才传 `true`。目标模型倍率高于默认模型而缺此标记时，直接返回 `needs-confirmation`，不执行、不扣费 |
| `baseRef` | string | worktree 基线，默认 `HEAD` |

配套只读工具：`codebuddy_models` —— 返回本机可用模型、各自倍率标签、上下文上限与是否支持推理，以及插件默认模型。成本是一次短会话（约 3–5 秒）。

## 模型选择

`model` 不传时用插件配置的默认模型（默认 `hy4flash-free`，免费）。难任务应当显式换更强的模型：

| 档位 | 代表模型（倍率） | 适合 |
| --- | --- | --- |
| 免费 | `hy4flash-free`（x0.00） | 机械改动、改文案、加一个文件、跑通小脚本 |
| 便宜 | `glm-5.3-flash` / `space-bunny` / `minimax-m3.1-flash`（x0.08）、`deepseek-v4.1-flash`（x0.11）、`mimo-v2.6-pro`（x0.13） | 常规功能开发、单文件重构 |
| 标准 | `hy4std`（x0.29）、`step-5`（x0.33）、`minimax-m4`（x0.35）、`deepseek-v4-pro`（x0.51） | 跨文件改动、需要读较多上下文、调试棘手缺陷 |
| 强 | `glm-5.4` / `glm-5.3`（x0.69）、`kimi-k2.8-preview`（x0.77）、`glm-5.2`（x0.79）、`kimi-k3.1-pro`（x0.97）、`kimi-k3-1`（x1.62） | 架构级改动、复杂算法、疑难问题 |

倍率只是计费系数，不代表质量线性关系；价格会变动，以 `codebuddy_models` 的实时返回为准。免费模型免的是积分、不是额度：`quota.percent` 仍按模型计。

**升档闸门（默认开启，`confirmModelUpgrade: true`）**：请求的模型倍率高于插件默认模型时，插件不会执行——先返回

```json
{ "status": "needs-confirmation",
  "upgrade": { "from": "hy4flash-free", "fromRate": 0, "to": "hy4std", "toRate": 0.29,
               "candidates": [{ "id": "hy4flash", "rate": 0.03 }, …] } }
```

调用方必须先问用户，用户同意后带 `userConfirmedUpgrade: true` 重试。轮数用尽（`rework-needed`）时，结果里也会带 `upgrade.candidates`，同样需要用户点头再升档。插件自身永远不会静默换强模型。

返回（JSON）：`status`（`passed` / `rework-needed` / `timeout` / `error`）、`rounds[]`（每轮的命令结果、评审分数与问题、工具调用数、权限次数、上下文用量、本轮 token / 缓存命中 / `credit` / `originalCredit`）、`usage`（合计 token、缓存命中率、`credit`、`originalCredit`、`quotaPercent`、`quotaResetAt`）、`creditRate`（模型倍率标签，仅作口径说明）、`model`（**实际生效**的模型，取自会话回报）、`worktree`（未通过时的路径与分支）、`acceptance`（含 `baselineBroken` 与 `effective`）、`elapsedMs` 等。

## 对话流状态卡

安装了 client 半后，**本轮回复末尾**（工具折叠组之外）会出现一张外包汇总卡，仅当该轮真的调用过 `codebuddy_delegate` 时才渲染：

- 顶部：状态徽标（已通过 / 需返工 / 超时 / 失败）+ 轮数与任务摘要。
- 指标格：工作状态、工作模型、使用积分、Token 消耗、缓存命中、工作时间。
- 展开「查看每轮验收与评审」可看每轮命令的成败与退出码、四项评审分数与问题、工作树路径、验收来源，以及基线已失败的命令。
- **Token 与缓存命中是真实值**：插件只读解析 CodeBuddy 自己的会话记录（`~/.codebuddy/projects/<编码目录>/<sessionId>.jsonl` 里的 `providerData.rawUsage`），按字节偏移增量求和，单轮与本轮合计都给；缓存命中率 = 命中 /（命中 + 未命中）。该文件属 CodeBuddy 内部格式，解析失败就退回「不可用」，不影响主流程。
- **使用积分是服务端记录的真实值**：每条请求的 `providerData.rawUsage` 里有 `credit`（实际扣的分）、`original_credit`（不打折原价）与 `quota`（模型额度用量百分比、重置时间）。免费模型 `credit` 为 0，但原价照记，所以卡片显示成 `0 积分（原价 0.54）`，展开区另有「额度用量 8%」。
  不自行按 token 折算：缓存折扣、输出倍率、每 k token 单价这类常数没有下发到客户端，自己复算必然和服务端对不上，记录值才是准的。
- 为什么不在工具组里：工具行由产品折叠在「已调用工具」组内；插件不得往会话日志追加自定义事件，所以独立聊天行不可行，本轮末尾的 `conversation.chat.turnTail` 是最外层可用的 additive 槽。
- **只在真调用过时才显示**：卡片按序号归属判断——只认「本轮 tail 的 `seq` 之前、最近一条用户消息之后」的 `codebuddy_delegate` 结果；没调用过的轮次渲染 `null`。不依赖 `location.turn`（实测是对象不是数字）。

## 权限声明（安装前请读）

- **文件**：在目标仓库内创建 `.dsh-codebuddy-worktrees/<runId>` 工作树；读取仓库文件与 diff；通过时删除该工作树与 `dsh-cb/*` 分支；**只读**解析 `~/.codebuddy/projects/**/<sessionId>.jsonl` 取 token 与缓存命中。
- **进程**：启动 `codebuddy --acp` 子进程（以及验收命令：`npm`/`pnpm`/`yarn`/`cargo`/`go`/`pytest`）。
- **网络**：只通过 codebuddy 自身与评审用的 `ctx.llm`；插件本身不直连网络。
- **全局 UI**：只在对话流内为 `codebuddy_delegate` 这一工具调用注册一张卡片（`conversation.chat.turnTail`），不改动任何产品区域；卸载时移除样式与注册。
- **凭据**：不读取、不写任何凭据；codebuddy 的登录态由它自己管理。

## 配置（`cordis.patch.yml` 的 config）

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `command` | `codebuddy` | 可执行文件。默认假设它在 PATH；**Windows 上如果只装了 CLI 且 PATH 里没有**，请按下面「本机覆盖」写 `node` 的绝对路径 |
| `args` | `['--acp']` | 传给 command 的参数 |
| `model` | `hy4flash-free` | codebuddy 侧模型，留空用会话默认 |
| `maxRounds` | `3` | 默认返工轮数 |
| `roundTimeoutMs` | `1800000` | 单轮超时（30 分钟） |
| `commandTimeoutMs` | `600000` | 单条验收命令超时（10 分钟） |
| `reviewThreshold` | `8` | 四项评分阈值 |
| `reviewProvider` / `reviewModel` | `deepseek-official` / `deepseek-flash` | 评审模型 |
| `keepWorktreeOnSuccess` | `false` | 通过后是否保留工作树 |
| `baselineCheck` | `true` | 开工前跑一遍验收命令，基线已失败的命令不参与判定 |
| `confirmModelUpgrade` | `true` | 目标模型倍率高于默认模型时要求 `userConfirmedUpgrade`，防止无意中烧积分 |

### 本机覆盖（不要把绝对路径写进仓库）

Loader 的覆盖会**替换整份 `config`**，所以要把其余字段一并重写。示例（profile 的 `cordis.patch.yml`）：

```yaml
- id: outsource-to-codebuddy
  name: dsh-outsource-to-codebuddy
  config:
    command: 'C:\path\to\node.exe'
    args: ['C:\path\to\node_modules\@tencent-ai\codebuddy-code\bin\codebuddy', '--acp']
    maxRounds: 3
    model: hy4flash-free
    roundTimeoutMs: 1800000
    commandTimeoutMs: 600000
    reviewThreshold: 8
    reviewProvider: deepseek-official
    reviewModel: deepseek-flash
    keepWorktreeOnSuccess: false
    baselineCheck: true
    confirmModelUpgrade: true
```

## 截图

![对话流末尾的外包状态卡](docs/card.png)

![用量指标：模型、积分、Token、缓存命中](docs/usage.png)

## 前置条件

- 本机已安装并登录 CodeBuddy CLI：`npm i -g @tencent-ai/codebuddy-code`，能运行 `codebuddy -p "hi"` 出结果。
- 目标目录是 git 仓库且**至少有一个提交**（空仓库无法建 worktree，插件会明确报错）。

## 安装与卸载

**从 GitHub 安装**，优先锁定 release 对应的 commit（40 位 SHA 见 Releases 页；也可用标签 `#v0.9.0`）：

```bash
pnpm add "github:lcohvne-tomorin/dsh-outsource-to-codebuddy#<40 位 commit>"
```

装完后把包里的 `cordis.patch.yml` 的 insert 行（`id: outsource-to-codebuddy` / `name: dsh-outsource-to-codebuddy`）加进 profile 的 `cordis.patch.yml`，或在插件管理页启用该 bundle。

**本地目录安装**：插件管理页 **Plugins → Add plugin** 选择本目录；或把本包放进 `<profile>/node_modules/` 并加同样的 insert 行。

**卸载**：禁用插件行即可移除工具注册；工作树是普通文件，按需 `git worktree remove` 清理。

> 本包 `private: true`，不发布到 npm；安装源只有 git。升级时把 commit 换成新的并更新索引/安装 spec。

## 验证状态（本次交付）

已实测：

- 宿主半端到端（真实 DSH 会话内调用本工具，codebuddy v2.191.0）：任务 → 建 worktree → codebuddy 改文件 → `npm run test` → 真 LLM 评审 → 清理工作树，`status: passed`。
- 失败路径矩阵（离线脚本 `scripts/matrix-smoke.mjs`）：返工两轮通过、单轮超时、无验收命令降级纯评审、二进制缺失快速报错（478ms）、空仓库明确报错。
- 基线检查：同一仓库同一任务，`baselineBroken: ["npm run test"]`、`effective: []`，任务靠评审通过，不再空转返工。
- client 半离线自检（`scripts/client-smoke.mjs`）：bundle id、槽位 `conversation.chat.turnTail`、样式注入、结果态渲染、空轮次与其他轮次不误渲染。
- **真实窗口目视（cua-driver 0.23.2 接管桌面窗口截图）**：卡片渲染在本轮回复末尾、工具折叠组之外，六项指标齐全，见 `docs/card.png`；用量字段实测见 `docs/usage.png`（`58,059 tok（入 57,882 / 出 177）`、`缓存命中 50%（命中 28,800）`、`使用积分 约 x0.00 credits`）。
- 用量解析离线自检（`scripts/usage-smoke.mjs`）：会话记录定位、增量读取、80% 命中率计算、半行 JSON 不误计且不推进偏移。
  未验证：展开「查看每轮验收与评审」的点击结果——合成点击在该 Electron 内容上未被接受（驱动返回 `effect: unverifiable`），需人工点一次确认。

**未做**：BrowserSkill 真实浏览器实测。本机 DSH 页面是桌面应用窗口（无地址栏、自定义 `dsh-app://` 协议、未开调试端口），bsk 只能驱动挂了扩展的 Chromium，无法接管；按 `dsh-doc` 的处置记录了限制，改用 cua-driver 在真实窗口取证。

## 限制

- 每仓库串行执行（worktree + 依赖安装不适合并发）。
- 单轮超时后不续跑，返回 `timeout` 并保留现场。
- 评审模型不可用时降级为「只认验收命令」，返回 `reviewAvailable: false`。

## 变更记录

见 [CHANGELOG.md](./CHANGELOG.md)。

版本号规则：修 bug 递增补丁号（`x.y.Z+1`）；加功能 / 改交互递增次版本号并归零补丁号（`x.Y+1.0`）；不兼容改动、架构重构或数据格式变更才动主版本号（`X+1.0.0`），且由项目所有者决定。
