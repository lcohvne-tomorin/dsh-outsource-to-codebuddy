/**
 * 用量采集：从 CodeBuddy 自己的会话记录里读真实 token 与缓存命中。
 *
 * CodeBuddy 把每次会话写在 ~/.codebuddy/projects/<编码目录>/<sessionId>.jsonl，
 * assistant 消息带 providerData.rawUsage。这里只做只读解析，按字节偏移增量求和，
 * 不修改任何文件。该文件属于 CodeBuddy 内部格式，升级可能变化，因此解析失败
 * 一律降级为「不可用」，不影响外包主流程。
 */

import { open, readdir, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export function codebuddyProjectsRoot() {
  return path.join(os.homedir(), '.codebuddy', 'projects')
}

export function emptyUsage() {
  return {
    promptTokens: null,
    completionTokens: null,
    totalTokens: null,
    cacheHitTokens: null,
    cacheMissTokens: null,
    // 服务端记录的真实扣费与原价（免费模型 credit 为 0，originalCredit 仍是原价）
    credit: null,
    originalCredit: null,
    quotaPercent: null,
    quotaResetAt: null,
    messages: 0,
  }
}

/** 按 sessionId 找到该会话的记录文件；找不到返回 null。 */
export async function findTranscript(sessionId, root = codebuddyProjectsRoot()) {
  if (typeof sessionId !== 'string' || sessionId === '') return null
  const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const candidate = path.join(root, entry.name, `${sessionId}.jsonl`)
    const info = await stat(candidate).catch(() => null)
    if (info !== null && info.isFile()) return { path: candidate, size: info.size }
  }
  return null
}

/** 当前文件字节数；文件不存在时返回 0。 */
export async function transcriptSize(filePath) {
  if (!filePath) return 0
  const info = await stat(filePath).catch(() => null)
  return info === null ? 0 : info.size
}

function numberOrNull(value) {
  return typeof value === 'number' && isFinite(value) ? value : null
}

/** 从一条记录里取 rawUsage；没有就返回 null。 */
export function usageFromRecord(record) {
  const raw =
    (record && record.providerData && record.providerData.rawUsage) ||
    (record && record.rawUsage) ||
    (record && record.message && record.message.usage) ||
    null
  if (raw === null || typeof raw !== 'object') return null
  const promptTokens = numberOrNull(raw.prompt_tokens ?? raw.input_tokens)
  const completionTokens = numberOrNull(raw.completion_tokens ?? raw.output_tokens)
  const cachedFromDetails = numberOrNull(raw.prompt_tokens_details?.cached_tokens)
  const cacheHitTokens = numberOrNull(raw.prompt_cache_hit_tokens) ?? cachedFromDetails
  const cacheMissTokens = numberOrNull(raw.prompt_cache_miss_tokens)
  const totalTokens = numberOrNull(raw.total_tokens)
  // 服务端已算好的扣费：credit 是实际扣的分，original_credit 是不打折的原价。
  const credit = numberOrNull(raw.credit)
  const originalCredit = numberOrNull(raw.original_credit)
  const quotaPercent = numberOrNull(raw.quota && raw.quota.percent)
  const quotaResetAt = raw.quota && raw.quota.reset_at ? String(raw.quota.reset_at) : null
  if (promptTokens === null && completionTokens === null && totalTokens === null
    && credit === null && originalCredit === null) return null
  return {
    promptTokens,
    completionTokens,
    totalTokens,
    cacheHitTokens,
    cacheMissTokens,
    credit,
    originalCredit,
    quotaPercent,
    quotaResetAt,
  }
}

function addField(total, addition) {
  if (addition === null || addition === undefined) return total
  return (total ?? 0) + addition
}

/** 汇总多条记录的 usage。 */
export function mergeUsage(base, addition) {
  if (addition === null) return base
  return {
    promptTokens: addField(base.promptTokens, addition.promptTokens),
    completionTokens: addField(base.completionTokens, addition.completionTokens),
    totalTokens: addField(base.totalTokens, addition.totalTokens),
    cacheHitTokens: addField(base.cacheHitTokens, addition.cacheHitTokens),
    cacheMissTokens: addField(base.cacheMissTokens, addition.cacheMissTokens),
    credit: addField(base.credit, addition.credit),
    originalCredit: addField(base.originalCredit, addition.originalCredit),
    // 额度用量取最新一次的非空记录，不做累加。
    quotaPercent: addition.quotaPercent ?? base.quotaPercent,
    quotaResetAt: addition.quotaResetAt ?? base.quotaResetAt,
    messages: base.messages + 1,
  }
}

/** 两份汇总相加；两边都为空时保持 null，避免把「无数据」显示成 0。 */
export function sumUsage(left, right) {
  const pick = (a, b) => (a === null && b === null ? null : (a ?? 0) + (b ?? 0))
  return {
    promptTokens: pick(left.promptTokens, right.promptTokens),
    completionTokens: pick(left.completionTokens, right.completionTokens),
    totalTokens: pick(left.totalTokens, right.totalTokens),
    cacheHitTokens: pick(left.cacheHitTokens, right.cacheHitTokens),
    cacheMissTokens: pick(left.cacheMissTokens, right.cacheMissTokens),
    credit: pick(left.credit, right.credit),
    originalCredit: pick(left.originalCredit, right.originalCredit),
    quotaPercent: right.quotaPercent ?? left.quotaPercent,
    quotaResetAt: right.quotaResetAt ?? left.quotaResetAt,
    messages: left.messages + right.messages,
  }
}

/**
 * 读取 fromByte 之后新增的完整行并汇总。
 * 不完整的末行留到下次读取，避免把半条 JSON 算进去。
 */
export async function readUsageSince(filePath, fromByte) {
  const empty = { nextByte: fromByte, usage: emptyUsage() }
  if (!filePath) return empty
  const handle = await open(filePath, 'r').catch(() => null)
  if (handle === null) return empty
  try {
    const info = await handle.stat()
    const start = Math.max(0, Math.min(fromByte, info.size))
    const length = info.size - start
    if (length <= 0) return { nextByte: info.size, usage: emptyUsage() }
    const buffer = Buffer.alloc(length)
    await handle.read(buffer, 0, length, start)
    const newline = buffer.lastIndexOf(0x0a)
    if (newline < 0) return { nextByte: start, usage: emptyUsage() }
    const complete = buffer.subarray(0, newline).toString('utf8')
    let usage = emptyUsage()
    for (const line of complete.split('\n')) {
      const trimmed = line.trim()
      if (trimmed === '') continue
      let record
      try {
        record = JSON.parse(trimmed)
      } catch {
        continue
      }
      const parsed = usageFromRecord(record)
      if (parsed !== null) usage = mergeUsage(usage, parsed)
    }
    return { nextByte: start + newline + 1, usage }
  } catch {
    return empty
  } finally {
    await handle.close().catch(() => {})
  }
}

/** 缓存命中率（0–100 的整数）；数据不足时返回 null。 */
export function cacheHitRate(usage) {
  if (!usage || usage.cacheHitTokens === null) return null
  const hit = usage.cacheHitTokens
  const miss = usage.cacheMissTokens
  if (miss !== null) {
    const total = hit + miss
    return total <= 0 ? null : Math.round((hit / total) * 100)
  }
  if (usage.promptTokens !== null && usage.promptTokens > 0) {
    return Math.round((hit / usage.promptTokens) * 100)
  }
  return null
}
