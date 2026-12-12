// usage.js 离线自检：会话记录解析、增量读取、缓存命中率、半行保护。
import { mkdtemp, mkdir, writeFile, appendFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { cacheHitRate, findTranscript, readUsageSince, sumUsage, emptyUsage } from '../lib/usage.js'

const root = await mkdtemp(path.join(tmpdir(), 'cbd-usage-'))
const sessionId = 'sess-test-1'
const projectDir = path.join(root, 'f-project-encoded')
await mkdir(projectDir, { recursive: true })
const file = path.join(projectDir, `${sessionId}.jsonl`)

function line(rawUsage) {
  return JSON.stringify({ type: 'message', providerData: { rawUsage } }) + '\n'
}

await writeFile(
  file,
  line({
    prompt_tokens: 1000,
    completion_tokens: 100,
    total_tokens: 1100,
    prompt_cache_hit_tokens: 800,
    prompt_cache_miss_tokens: 200,
  }) + line({ input_tokens: 500, output_tokens: 50, total_tokens: 550 }),
)

const found = await findTranscript(sessionId, root)
if (found === null) throw new Error('未找到会话记录')
if (found.path !== file) throw new Error('会话记录路径不匹配')

const first = await readUsageSince(file, 0)
if (first.usage.messages !== 2) throw new Error(`首轮应汇总 2 条，实际 ${first.usage.messages}`)
if (first.usage.promptTokens !== 1500) throw new Error(`promptTokens 应为 1500，实际 ${first.usage.promptTokens}`)
if (first.usage.completionTokens !== 150) throw new Error('completionTokens 汇总错误')
if (first.usage.cacheHitTokens !== 800) throw new Error('cacheHitTokens 汇总错误')
if (cacheHitRate(first.usage) !== 80) throw new Error(`缓存命中率应为 80，实际 ${cacheHitRate(first.usage)}`)

// 增量：只读新增部分
await appendFile(file, line({ prompt_tokens: 10, completion_tokens: 1, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 10 }))
const second = await readUsageSince(file, first.nextByte)
if (second.usage.messages !== 1) throw new Error('增量读取条数错误')
if (second.usage.promptTokens !== 10) throw new Error('增量读取 token 错误')

// 半行保护：写半条 JSON，不能被计入，也不能推进偏移
await appendFile(file, '{"type":"message","providerData":{"rawUsage":{"prompt_tokens":9999')
const third = await readUsageSince(file, second.nextByte)
if (third.usage.messages !== 0) throw new Error('半行不应被计入')
if (third.nextByte !== second.nextByte) throw new Error('半行不应推进读取偏移')

// 补齐半行后应能读到
await appendFile(file, '}}}\n')
const fourth = await readUsageSince(file, third.nextByte)
if (fourth.usage.promptTokens !== 9999) throw new Error('补齐后的记录应被读到')

const summed = sumUsage(emptyUsage(), first.usage)
if (summed.totalTokens !== 1650) throw new Error(`总计应为 1650，实际 ${summed.totalTokens}`)

await rm(root, { recursive: true, force: true })
console.log('usage smoke ok:', JSON.stringify({
  messages: first.usage.messages,
  promptTokens: first.usage.promptTokens,
  cacheHitRate: cacheHitRate(first.usage),
  halfLineGuarded: true,
}))
