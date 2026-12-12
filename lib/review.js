/**
 * LLM 评审：对照任务要求给四项打分，全项达阈值才算通过。
 *
 * 走 DSH 的 ctx.llm（provider/model 可配置），不做任何内部对象外传。
 */

const SYSTEM_PROMPT = [
  'You are a strict code reviewer for an outsourced change.',
  'Judge only from the supplied task text and diff. Do not assume work that is not in the diff.',
  'Score four dimensions from 0 to 10 (integers):',
  '- correctness: the change does what the task asked, without obvious bugs.',
  '- completeness: every requirement in the task is implemented; no partial work.',
  '- standards: the change follows the repository\'s existing style and structure.',
  '- regressions: the change avoids breaking existing behaviour (10 = no regression risk found).',
  'Return ONLY compact JSON: {"correctness":n,"completeness":n,"standards":n,"regressions":n,'
    + '"verdict":"pass"|"rework","issues":["..."]}',
  'issues must be concrete, actionable sentences for the next attempt; empty when verdict is pass.',
].join('\n')

function buildUserPrompt({ task, diffText, commandSummary, round }) {
  return [
    `Task (round ${round}):`,
    task,
    '',
    'Verification commands (already run by the caller):',
    commandSummary,
    '',
    'Diff under review:',
    diffText.trim() === '' ? '(no file changes)' : diffText,
  ].join('\n')
}

/** 从模型输出里取出 JSON 对象；容忍 ```json 围栏与前后解释文字。 */
export function parseReviewJson(text) {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)
  const candidate = fenced ? fenced[1] : text
  const start = candidate.indexOf('{')
  const end = candidate.lastIndexOf('}')
  if (start < 0 || end <= start) throw new Error('评审没有返回 JSON')
  return JSON.parse(candidate.slice(start, end + 1))
}

function clampScore(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return 0
  return Math.max(0, Math.min(10, Math.round(number)))
}

/**
 * 调用评审模型。
 * @param {object} options
 * @param {any} options.llm ctx.llm
 * @param {string} options.provider
 * @param {string} options.model
 * @param {string} options.task
 * @param {string} options.diffText
 * @param {string} options.commandSummary
 * @param {number} options.round
 * @param {number} options.threshold
 * @param {AbortSignal} [options.signal]
 */
export async function reviewChanges({
  llm,
  provider,
  model,
  task,
  diffText,
  commandSummary,
  round,
  threshold,
  signal,
  maxTokens = 1500,
}) {
  const startedAt = Date.now()
  const chunks = llm.stream({
    provider,
    model,
    system: SYSTEM_PROMPT,
    messages: [
      {
        role: 'user',
        content: [{ type: 'text', text: buildUserPrompt({ task, diffText, commandSummary, round }) }],
      },
    ],
    maxTokens,
    signal,
  })

  let text = ''
  for await (const chunk of chunks) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  if (text.trim() === '') throw new Error('评审模型没有输出文本')

  const parsed = parseReviewJson(text)
  const scores = {
    correctness: clampScore(parsed.correctness),
    completeness: clampScore(parsed.completeness),
    standards: clampScore(parsed.standards),
    regressions: clampScore(parsed.regressions),
  }
  const issues = Array.isArray(parsed.issues)
    ? parsed.issues.map((item) => String(item)).filter((item) => item.trim() !== '').slice(0, 10)
    : []
  const passed = Object.values(scores).every((score) => score >= threshold)
  return {
    passed,
    scores,
    threshold,
    verdict: passed ? 'pass' : 'rework',
    issues,
    durationMs: Date.now() - startedAt,
  }
}
