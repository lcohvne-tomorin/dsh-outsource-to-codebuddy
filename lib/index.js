/**
 * dsh-outsource-to-codebuddy — host 半（Node 侧）
 *
 * 把开发任务外包给本机 codebuddy（ACP over stdio），在隔离 git worktree 中执行；
 * 每轮跑确定性验收命令 + LLM 评审，不达标带缺陷描述返工，默认 3 轮。
 */

import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { AcpClient } from './acp-client.js'
import {
  collectDiff,
  createWorktree,
  describeChanges,
  git,
  headShort,
  removeWorktree,
  resolveRepoRoot,
} from './worktree.js'
import { detectAcceptanceCommands, runAcceptancePlan } from './verify.js'
import { reviewChanges } from './review.js'
import { cacheHitRate, emptyUsage, findTranscript, readUsageSince, sumUsage, transcriptSize } from './usage.js'

export const name = 'dsh-outsource-to-codebuddy'

const DEFAULTS = {
  command: 'codebuddy',
  args: ['--acp'],
  model: '',
  maxRounds: 3,
  roundTimeoutMs: 30 * 60 * 1000,
  commandTimeoutMs: 10 * 60 * 1000,
  reviewThreshold: 8,
  reviewProvider: 'deepseek-official',
  reviewModel: 'deepseek-flash',
  keepWorktreeOnSuccess: false,
  baselineCheck: true,
  // 升档必须显式确认：目标模型倍率高于默认模型时，没有 userConfirmedUpgrade 就拒绝执行。
  confirmModelUpgrade: true,
}

const TEXT_TAIL = 4000

/** 同一仓库串行执行：worktree 与 node_modules 这类资源不适合并发。 */
const repoQueues = new Map()

function enqueueForRepo(repoRoot, job) {
  const previous = repoQueues.get(repoRoot) ?? Promise.resolve()
  const next = previous.then(job, job)
  repoQueues.set(
    repoRoot,
    next.then(
      () => undefined,
      () => undefined,
    ),
  )
  return next
}

function makeRunId() {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)
  return `${stamp}-${randomUUID().slice(0, 6)}`
}

function tailText(text, limit = TEXT_TAIL) {
  const trimmed = String(text ?? '').trim()
  return trimmed.length > limit ? '…' + trimmed.slice(-limit) : trimmed
}

/** 组装返工提示：原任务 + 上轮失败输出 + 评审要点 + diff 摘要。 */
function buildReworkPrompt({ task, round, commandSummary, failing, reviewIssues, diffSummary }) {
  return [
    `继续完成同一个任务（第 ${round} 轮）。任务是：`,
    task,
    '',
    '上一轮的验收情况：',
    commandSummary,
    '',
    failing === '' ? '' : '上一轮失败命令的输出（必须据此修正）：\n' + failing,
    '',
    reviewIssues.length === 0 ? '' : '评审指出的问题：\n' + reviewIssues.map((item) => `- ${item}`).join('\n'),
    '',
    '上一轮的改动概览：',
    diffSummary,
    '',
    '请直接修改代码修掉上述问题，不要重述计划。完成后再停。',
  ]
    .filter((line) => line !== '')
    .join('\n')
}

function summarizeCommands(results) {
  if (results.length === 0) return '（未探测到可执行的验收命令）'
  return results
    .map((item) => `${item.ok ? 'PASS' : 'FAIL'} ${item.label} (exit ${item.exitCode}, ${item.durationMs}ms)`)
    .join('\n')
}

function failingOutput(results) {
  return results
    .filter((item) => !item.ok)
    .map((item) => `### ${item.label}\n${item.output}`)
    .join('\n\n')
}

/** 启动前自检：找得到可执行文件、能握手上 ACP。 */
async function preflight({ command, args, cwd }) {
  if ((path.isAbsolute(command) || command.includes('\\') || command.includes('/')) && !existsSync(command)) {
    throw new Error(
      `找不到 codebuddy 可执行文件：${command}。请安装官方 CLI（npm i -g @tencent-ai/codebuddy-code），`
        + '或在插件配置里把 command/args 指向实际入口。',
    )
  }
  const client = new AcpClient({ command, args, cwd })
  client.start()
  try {
    const init = await client.request(
      'initialize',
      {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
      },
      { timeoutMs: 60000 },
    )
    return { client, init }
  } catch (error) {
    await client.dispose()
    const missing = /ENOENT/.test(String(error && error.message))
    throw new Error(
      missing
        ? `找不到可执行文件 ${command}（ENOENT）。请安装官方 CLI（npm i -g @tencent-ai/codebuddy-code），`
          + '或在 profile 的 cordis.patch.yml 里用 id 覆盖 command/args 指向 node + bin/codebuddy（Windows 常见做法）。'
        : `codebuddy ACP 握手失败（命令：${command} ${args.join(' ')}）：${error.message}。`
          + ' 若未安装，请执行 npm i -g @tencent-ai/codebuddy-code 后在插件配置里指向 codebuddy。',
    )
  }
}

/** 从 "x0.29 credits" 这类标签里取倍率；取不到返回 null。 */
export function parseRate(label) {
  if (typeof label !== 'string') return null
  const matched = /x\s*([0-9]+(?:\.[0-9]+)?)\s*credits/i.exec(label)
  if (matched === null) return null
  const value = Number(matched[1])
  return isFinite(value) ? value : null
}

/** 列出比当前模型更贵、可用于升档的候选（按倍率升序取前三个）。 */
export function upgradeCandidates(options, currentId) {
  const current = options.find((option) => option.value === currentId)
  const currentRate = parseRate(current?._meta?.credits)
  return options
    .map((option) => ({
      id: option.value,
      name: option.name,
      rate: parseRate(option._meta?.credits),
      rateLabel: option._meta?.credits ?? null,
    }))
    .filter((item) => item.rate !== null && currentRate !== null && item.rate > currentRate)
    .sort((left, right) => left.rate - right.rate)
    .slice(0, 3)
}

/**
 * 执行一次外包任务。
 * @returns {Promise<object>} 纯 JSON 结果
 */
async function delegate({ args, exec, settings, llm, logger }) {
  const startedAt = Date.now()
  const cwd = args.cwd ?? process.cwd()
  const maxRounds = Number.isInteger(args.maxRounds) ? args.maxRounds : settings.maxRounds
  const commandTimeoutMs = settings.commandTimeoutMs
  const roundTimeoutMs = settings.roundTimeoutMs
  const threshold = settings.reviewThreshold
  // 验收命令（npm/pnpm 等）常与 codebuddy 的 node 同目录；补进 PATH，避免宿主 PATH 与终端不一致。
  const extraPath = settings.command && /node(\.exe)?$/i.test(settings.command)
    ? path.dirname(settings.command)
    : undefined

  let repoRoot
  let worktreePath
  let branch
  let baseShort = 'HEAD'
  let detection = { source: 'none', commands: [] }
  const rounds = []
  let status = 'failed'
  let stopReason = ''
  let reviewAvailable = Boolean(llm)
  let client

  try {
    repoRoot = await resolveRepoRoot(cwd)
  } catch (error) {
    return {
      ok: false,
      status: 'error',
      message: error.message,
      rounds,
      elapsedMs: Date.now() - startedAt,
    }
  }

  try {
    const created = await createWorktree({ repoRoot, runId: makeRunId(), baseRef: args.baseRef })
    worktreePath = created.worktreePath
    branch = created.branch
  } catch (error) {
    return {
      ok: false,
      status: 'error',
      message: `创建 worktree 失败：${error.message}。空仓库（没有任何提交）无法做 worktree 隔离，请先提交一次再重试。`,
      rounds,
      elapsedMs: Date.now() - startedAt,
    }
  }

  baseShort = await headShort(repoRoot).catch(() => 'HEAD')

  try {
    detection = args.acceptanceCommands && args.acceptanceCommands.length > 0
      ? {
          source: 'explicit',
          commands: args.acceptanceCommands.map((line) => {
            const [command, ...rest] = String(line).trim().split(/\s+/)
            return { label: String(line), command, args: rest }
          }),
        }
      : await detectAcceptanceCommands(worktreePath)
  } catch (error) {
    logger.warn(`[outsource-to-codebuddy] 验收命令探测失败：${error.message}`)
  }

  // 基线检查：干净 worktree 上先跑一遍。基线就红的命令与本次改动无关，
  // 若照旧参与判定，会逼 codebuddy 去改无关文件，白烧返工轮次。
  let baselineBroken = []
  let effectiveCommands = detection.commands
  if (settings.baselineCheck !== false && detection.commands.length > 0) {
    const baseline = await runAcceptancePlan({
      commands: detection.commands,
      cwd: worktreePath,
      timeoutMs: commandTimeoutMs,
      signal: exec.signal,
      extraPath,
    }).catch((error) => {
      logger.warn(`[outsource-to-codebuddy] 基线检查执行失败：${error.message}`)
      return null
    })
    if (baseline) {
      baselineBroken = baseline.results.filter((item) => !item.ok).map((item) => item.label)
      effectiveCommands = detection.commands.filter((item) => !baselineBroken.includes(item.label))
      if (baselineBroken.length > 0) {
        // 基线命令可能留下构建产物，先还原已跟踪文件，保持外包起点干净。
        await git(worktreePath, ['checkout', '--', '.']).catch(() => {})
        logger.warn(
          `[outsource-to-codebuddy] 基线已失败的验收命令不参与判定：${baselineBroken.join('；')}`,
        )
      }
    }
  }

  try {
    const ready = await preflight({ command: settings.command, args: settings.args, cwd: worktreePath })
    client = ready.client
    const initInfo = ready.init?.agentInfo ?? {}

    const session = await client.request(
      'session/new',
      { cwd: worktreePath, mcpServers: [] },
      { timeoutMs: 120000 },
    )
    const sessionId = session.sessionId
    let configOptions = Array.isArray(session.configOptions) ? session.configOptions : []
    let modelOption = configOptions.find((option) => option.category === 'model')

    // 真正把模型下发给 codebuddy：不调用 set_config_option 的话，model 参数只是显示值。
    const sessionDefaultModel = modelOption?.currentValue ?? ''
    const requestedModel = args.model || settings.model || ''
    const currentModel = sessionDefaultModel
    if (requestedModel !== '' && requestedModel !== 'default' && requestedModel !== currentModel) {
      try {
        const applied = await client.request(
          'session/set_config_option',
          { sessionId, configId: 'model', type: 'id', value: requestedModel },
          { timeoutMs: 60000 },
        )
        if (Array.isArray(applied?.configOptions)) configOptions = applied.configOptions
        modelOption = configOptions.find((option) => option.category === 'model') ?? modelOption
      } catch (error) {
        const available = (modelOption?.options ?? []).map((option) => option.value).join(', ')
        throw new Error(
          `设置模型 ${requestedModel} 失败：${error.message}。可用模型：${available || '（未返回）'}`,
        )
      }
    }
    // 以会话回报的当前值为准，而不是调用参数：这样卡片显示的一定是实际生效的模型。
    let model = modelOption?.currentValue ?? requestedModel

    // 升档闸门：目标模型的倍率高于默认模型时必须先由用户确认，
    // 否则一次委派就可能用掉大量积分。插件自己永远不会静默升档。
    const rateById = new Map(
      (modelOption?.options ?? []).map((option) => [option.value, parseRate(option._meta?.credits)]),
    )
    const baseModelId = settings.model || sessionDefaultModel
    const baseRate = rateById.get(baseModelId) ?? null
    const targetRate = rateById.get(model) ?? null
    if (
      settings.confirmModelUpgrade !== false
      && model !== baseModelId
      && targetRate !== null
      && baseRate !== null
      && targetRate > baseRate
      && args.userConfirmedUpgrade !== true
    ) {
      if (client) {
        await client.dispose()
        client = undefined
      }
      await removeWorktree({ repoRoot, worktreePath, branch }).catch(() => {})
      return {
        ok: false,
        status: 'needs-confirmation',
        message:
          `模型 ${model} 的计费倍率 ${targetRate} 高于默认模型 ${baseModelId}（${baseRate}）。`
            + ' 请先询问用户是否接受这次升档；用户确认后再以 userConfirmedUpgrade: true 重试。',
        upgrade: {
          from: baseModelId,
          fromRate: baseRate,
          to: model,
          toRate: targetRate,
          factor: baseRate > 0 ? Math.round((targetRate / baseRate) * 100) / 100 : null,
          candidates: upgradeCandidates(modelOption?.options ?? [], baseModelId),
        },
        rounds: [],
        elapsedMs: Date.now() - startedAt,
      }
    }

    // CodeBuddy 只给模型倍率标签（如 "x0.29 credits"），没有已消耗积分字段。
    const creditRate = (() => {
      const selected = (modelOption?.options ?? []).find((option) => option.value === model)
      const credits = selected?._meta?.credits
      return typeof credits === 'string' && credits.trim() !== '' ? credits.trim() : null
    })()

    // 真实 token 与缓存命中来自 CodeBuddy 自己的会话记录（按字节偏移增量读取）。
    let transcriptPath = null
    let tokenTotals = emptyUsage()
    const transcript = await findTranscript(sessionId)
    if (transcript !== null) transcriptPath = transcript.path

    const usage = { contextUsed: null, contextSize: null }
    let assistantText = ''
    let toolCalls = 0
    let permissions = 0
    let granted = 0

    client.onEvent = (event) => {
      if (event.kind === 'permission') {
        permissions += 1
        if (event.granted) granted += 1
        return
      }
      const update = event.params?.update ?? {}
      if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
        assistantText += update.content.text
      } else if (update.sessionUpdate === 'tool_call') {
        toolCalls += 1
      } else if (update.sessionUpdate === 'usage_update') {
        if (typeof update.used === 'number') usage.contextUsed = update.used
        if (typeof update.size === 'number') usage.contextSize = update.size
      } else if (update.sessionUpdate === 'config_option_update') {
        const current = (update.configOptions ?? []).find((option) => option.category === 'model')
        if (current?.currentValue) model = current.currentValue
      }
    }

    for (let round = 1; round <= maxRounds; round += 1) {
      const roundStartedAt = Date.now()
      assistantText = ''
      toolCalls = 0
      permissions = 0
      granted = 0

      let promptText
      if (round === 1) {
        promptText = args.task
      } else {
        const previous = rounds[rounds.length - 1]
        promptText = buildReworkPrompt({
          task: args.task,
          round,
          commandSummary: summarizeCommands(previous?.commands ?? []),
          failing: tailText(
            (previous?.commands ?? [])
              .filter((item) => !item.ok)
              .map((item) => `### ${item.label}\n${item.output}`)
              .join('\n\n'),
            6000,
          ),
          reviewIssues: previous?.review?.issues ?? [],
          diffSummary: previous?.diffSummary ?? '（无改动）',
        })
      }

      // 会话记录可能在第一轮之后才出现，每轮开始前再定位一次。
      if (transcriptPath === null) {
        const found = await findTranscript(sessionId)
        if (found !== null) transcriptPath = found.path
      }
      const transcriptBefore = await transcriptSize(transcriptPath)

      const promptAbort = AbortSignal.any(
        [AbortSignal.timeout(roundTimeoutMs), exec.signal].filter(Boolean),
      )
      let promptResult
      try {
        promptResult = await client.request(
          'session/prompt',
          { sessionId, prompt: [{ type: 'text', text: promptText }] },
          { signal: promptAbort },
        )
      } catch (error) {
        const timedOut = promptAbort.aborted && !(exec.signal?.aborted ?? false)
        status = timedOut ? 'timeout' : 'failed'
        stopReason = error.message
        try {
          client.notify('session/cancel', { sessionId })
        } catch {
          // 连接可能已关闭
        }
        rounds.push({
          round,
          durationMs: Date.now() - roundStartedAt,
          error: error.message,
          promptChars: promptText.length,
        })
        break
      }

      stopReason = promptResult?.stopReason ?? ''

      // 本轮真实用量：只统计本次 prompt 之后新增的记录行。
      const transcriptDelta = await readUsageSince(transcriptPath, transcriptBefore)
      const roundTokens = transcriptDelta.usage
      if (roundTokens.messages > 0) tokenTotals = sumUsage(tokenTotals, roundTokens)

      const acceptance = await runAcceptancePlan({
        commands: effectiveCommands,
        cwd: worktreePath,
        timeoutMs: commandTimeoutMs,
        signal: exec.signal,
        extraPath,
      })

      const diff = await collectDiff(worktreePath)
      const changes = await describeChanges(worktreePath)
      const diffSummary = changes.files.length === 0 ? '（无改动）' : changes.files.slice(0, 40).join('\n')

      let review = null
      let roundPassed = acceptance.ok
      if (acceptance.ok && llm) {
        try {
          review = await reviewChanges({
            llm,
            provider: settings.reviewProvider,
            model: settings.reviewModel,
            task: args.task,
            diffText: diff.text,
            commandSummary: summarizeCommands(acceptance.results),
            round,
            threshold,
            signal: exec.signal,
          })
          roundPassed = review.passed
        } catch (error) {
          reviewAvailable = false
          logger.warn(`[outsource-to-codebuddy] 评审失败，降级为只跑命令：${error.message}`)
          review = { passed: null, error: error.message, issues: [] }
          roundPassed = acceptance.ok
        }
      } else if (acceptance.ok && !llm) {
        reviewAvailable = false
      }

      rounds.push({
        round,
        durationMs: Date.now() - roundStartedAt,
        promptChars: promptText.length,
        assistantText: tailText(assistantText),
        toolCalls,
        permissions,
        permissionsGranted: granted,
        usage: {
          ...usage,
          promptTokens: roundTokens.promptTokens,
          completionTokens: roundTokens.completionTokens,
          totalTokens: roundTokens.totalTokens,
          cacheHitTokens: roundTokens.cacheHitTokens,
          cacheMissTokens: roundTokens.cacheMissTokens,
          cacheHitRate: cacheHitRate(roundTokens),
          credit: roundTokens.credit,
          originalCredit: roundTokens.originalCredit,
        },
        stopReason,
        commands: acceptance.results.map((item) => ({
          label: item.label,
          ok: item.ok,
          exitCode: item.exitCode,
          durationMs: item.durationMs,
          output: tailText(item.output, 3000),
        })),
        diffSummary,
        review,
        passed: roundPassed,
      })

      if (roundPassed) {
        status = 'passed'
        break
      }
      if (round === maxRounds) {
        status = 'rework-needed'
        break
      }
      if (!acceptance.ok) {
        // 记录失败输出，下一轮作为返工依据（已在 rounds 里）
        logger.info('[outsource-to-codebuddy] 验收命令未通过，进入返工')
      }
    }

    // 先关掉 codebuddy 进程再删工作树：Windows 上残留句柄会让删除失败。
    if (client) {
      await client.dispose()
      client = undefined
    }

    const finalChanges = await describeChanges(worktreePath)

    if (status === 'passed' && !settings.keepWorktreeOnSuccess) {
      await removeWorktree({ repoRoot, worktreePath, branch }).catch((error) => {
        logger.warn(`[outsource-to-codebuddy] 清理工作树失败：${error.message}`)
      })
    }

    return {
      ok: status === 'passed',
      status,
      rounds,
      model,
      baseRef: baseShort,
      worktree: status === 'passed' && !settings.keepWorktreeOnSuccess
        ? null
        : { path: worktreePath, branch, files: finalChanges.files.slice(0, 100) },
      acceptance: {
        source: detection.source,
        commands: detection.commands.map((item) => item.label),
        baselineBroken,
        effective: effectiveCommands.map((item) => item.label),
      },
      // 轮数用尽仍未过：给出更贵档位的候选，由调用方先问用户再升档。
      // 用条件展开而不是 undefined，避免产出非 lossless JSON。
      ...(status === 'rework-needed'
        ? {
            upgrade: {
              current: model,
              currentRate: rateById.get(model) ?? null,
              candidates: upgradeCandidates(modelOption?.options ?? [], model),
            },
          }
        : {}),
      reviewAvailable,
      reviewThreshold: threshold,
      usage: {
        promptTokens: tokenTotals.promptTokens,
        completionTokens: tokenTotals.completionTokens,
        totalTokens: tokenTotals.totalTokens,
        cacheHitTokens: tokenTotals.cacheHitTokens,
        cacheMissTokens: tokenTotals.cacheMissTokens,
        cacheHitRate: cacheHitRate(tokenTotals),
        credit: tokenTotals.credit,
        originalCredit: tokenTotals.originalCredit,
        quotaPercent: tokenTotals.quotaPercent,
        quotaResetAt: tokenTotals.quotaResetAt,
        messages: tokenTotals.messages,
      },
      // 模型倍率标签（如 "x0.29 credits"），仅用于说明口径。
      creditRate,
      agent: initInfo,
      elapsedMs: Date.now() - startedAt,
      stopReason,
    }
  } catch (error) {
    logger.warn(`[outsource-to-codebuddy] 任务失败：${error.message}`)
    return {
      ok: false,
      status: 'error',
      message: error.message,
      rounds,
      worktree: worktreePath === undefined ? null : { path: worktreePath, branch },
      acceptance: {
        source: detection.source,
        commands: detection.commands.map((item) => item.label),
        baselineBroken,
        effective: effectiveCommands.map((item) => item.label),
      },
      elapsedMs: Date.now() - startedAt,
    }
  } finally {
    if (client) await client.dispose()
  }
}

const PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    task: {
      type: 'string',
      description: '交给 codebuddy 的完整任务描述，含验收要求。',
    },
    cwd: {
      type: 'string',
      description: '目标项目目录，默认为当前工作目录；必须是 git 仓库内路径。',
    },
    acceptanceCommands: {
      type: 'array',
      items: { type: 'string' },
      description: '覆盖自动探测的验收命令（如 "npm run test --silent"）；留空则自动探测。',
    },
    maxRounds: {
      type: 'integer',
      description: '最多轮数，默认 3；超限停在 worktree 并返回 rework-needed。',
    },
    model: {
      type: 'string',
      description: 'codebuddy 侧模型 id（先调 codebuddy_models 取可用列表）。留空或 "default" 用插件配置的默认模型；难任务应显式换成更强的模型。',
    },
    baseRef: {
      type: 'string',
      description: 'worktree 的分支基线，默认 HEAD。',
    },
    userConfirmedUpgrade: {
      type: 'boolean',
      description: '用户已明确同意这次升档时才传 true。目标模型倍率高于默认模型时，缺这个标记会直接返回 needs-confirmation 而不执行。',
    },
  },
  required: ['task'],
}

/**
 * 列出 CodeBuddy 可用模型（只读：起一个短会话读配置，然后关闭）。
 * 让调用方按任务难度自己挑，而不是被默认的免费模型绑死。
 */
async function listModels({ settings, logger }) {
  const client = new AcpClient({ command: settings.command, args: settings.args, cwd: process.cwd() })
  client.start()
  try {
    await client.request(
      'initialize',
      {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      },
      { timeoutMs: 60000 },
    )
    const session = await client.request(
      'session/new',
      { cwd: process.cwd(), mcpServers: [] },
      { timeoutMs: 120000 },
    )
    const option = (session.configOptions ?? []).find((item) => item.category === 'model')
    const models = (option?.options ?? []).map((item) => ({
      id: item.value,
      name: item.name,
      rate: item._meta?.credits ?? null,
      maxInputTokens: item._meta?.maxInputTokens ?? null,
      reasoning: item._meta?.supportsReasoning === true,
    }))
    return {
      ok: true,
      defaultModel: option?.currentValue ?? null,
      pluginDefault: settings.model || null,
      models,
    }
  } catch (error) {
    logger.warn(`[outsource-to-codebuddy] 列模型失败：${error.message}`)
    const missing = /ENOENT/.test(String(error && error.message))
    return {
      ok: false,
      message: missing
        ? `找不到可执行文件 ${settings.command}（ENOENT）。请安装官方 CLI，或在本机 profile patch 里覆盖 command/args。`
        : error.message,
      models: [],
    }
  } finally {
    await client.dispose()
  }
}

const MODELS_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {},
  required: [],
}

export function apply(ctx, config) {
  const settings = { ...DEFAULTS, ...(config ?? {}) }

  ctx.inject(['tools'], (toolContext) => {
    const tools = toolContext.get('tools')
    if (tools === undefined) {
      ctx.logger.warn('[outsource-to-codebuddy] tools 服务不可用，跳过工具注册')
      return
    }

    toolContext.effect(
      () =>
        tools.register({
          name: 'codebuddy_delegate',
          description:
            'Delegate a coding task to the local CodeBuddy agent (ACP over stdio), run it inside an isolated git worktree, then gate the result with the repository\'s own verification commands plus a four-dimension model review; rework automatically with the failures until it passes or rounds run out. Returns per-round commands, review scores and issues, the worktree path when the work is not accepted, token/cache/credit usage, and the final verdict. Pick the model per task: call codebuddy_models first, keep the cheap default for small mechanical edits, and pass a stronger model for novel design, tricky debugging, or multi-file refactors. Cost guard: a model whose rate is higher than the plugin default is refused with status needs-confirmation unless the call passes userConfirmedUpgrade: true, so ask the user before upgrading. A rework-needed result carries upgrade candidates; ask the user which one, if any, to try next.',
          parameters: PARAMETERS,
          output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
          },
          execute: async (args, exec) => {
            const llm = ctx.get('llm')
            return enqueueForRepo(String(args.cwd ?? process.cwd()), () =>
              delegate({ args, exec, settings, llm, logger: ctx.logger }),
            )
          },
        }),
      'codebuddy-delegate: tool',
    )

    toolContext.effect(
      () =>
        tools.register({
          name: 'codebuddy_models',
          description:
            'List the CodeBuddy models this machine can use for codebuddy_delegate, with each model\'s rate label, context limit and reasoning support, plus the plugin default. Call it before choosing a model for a non-trivial task; costs one short CodeBuddy session.',
          parameters: MODELS_PARAMETERS,
          output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
          },
          execute: async () => listModels({ settings, logger: ctx.logger }),
        }),
      'codebuddy-delegate: models tool',
    )
  })

  ctx.logger.info(
    `[outsource-to-codebuddy] host 半就绪（command=${settings.command}，rounds=${settings.maxRounds}，`
      + `host=${os.platform()}）`,
  )
}
