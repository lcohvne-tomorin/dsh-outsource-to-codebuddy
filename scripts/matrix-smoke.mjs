// 失败路径矩阵冒烟：返工、超时、无验收命令、二进制缺失。
// 需要三个测试仓库，用 PROBE_ROOT 指向它们所在的目录：
//   PROBE_ROOT=/path/to/probe
//   ├── repo-rework   验收要求 smoke-v2（用于逼出返工）
//   ├── repo-plain    无 package.json（用于「无验收命令」）
//   └── repo-empty    空仓库（用于 worktree 失败）
// CLI 由 CODEBUDDY_CMD / CODEBUDDY_ARGS 指定，默认 codebuddy --acp。
import path from 'node:path'
import { apply } from '../lib/index.js'

const probeRoot = process.env.PROBE_ROOT || ''
if (probeRoot === '') {
  console.error('matrix-smoke: 需要 PROBE_ROOT 指向测试仓库集合目录（repo-rework / repo-plain / repo-empty）')
  process.exit(2)
}

const repos = {
  rework: path.join(probeRoot, 'repo-rework'),
  plain: path.join(probeRoot, 'repo-plain'),
  empty: path.join(probeRoot, 'repo-empty'),
}

const base = {
  command: process.env.CODEBUDDY_CMD || 'codebuddy',
  args: (process.env.CODEBUDDY_ARGS || '--acp').split(/\s+/).filter(Boolean),
}

function stubLlm() {
  return {
    stream() {
      const payload = JSON.stringify({
        correctness: 9, completeness: 9, standards: 9, regressions: 9, verdict: 'pass', issues: [],
      })
      return (async function* () {
        yield { type: 'text-delta', index: 0, text: payload }
        yield { type: 'finish', reason: 'stop' }
      })()
    },
  }
}

function makeCtx() {
  let registered
  const ctx = {
    logger: console,
    get: (name) => (name === 'llm' ? stubLlm() : undefined),
    inject: (_names, callback) => {
      callback({
        get: (name) => (name === 'tools'
          ? { register: (definition) => { registered = definition; return () => {} } }
          : undefined),
        effect: (fn) => fn(),
      })
    },
  }
  apply(ctx, undefined)
  return () => registered
}

async function runCase(name, config, args) {
  let registered
  const ctx = {
    logger: console,
    get: (n) => (n === 'llm' ? stubLlm() : undefined),
    inject: (_names, callback) => {
      callback({
        get: (n) => (n === 'tools' ? { register: (d) => { registered = d; return () => {} } } : undefined),
        effect: (fn) => fn(),
      })
    },
  }
  apply(ctx, { ...base, ...config })
  const startedAt = Date.now()
  let result
  try {
    result = await registered.execute({ maxRounds: 2, ...args }, { signal: new AbortController().signal })
  } catch (error) {
    result = { status: 'threw', message: error.message }
  }
  console.log(`\n=== ${name} ===`)
  console.log('status:', result.status, '| ok:', result.ok, '| elapsedMs:', Date.now() - startedAt)
  if (result.message) console.log('message:', result.message.slice(0, 200))
  if (Array.isArray(result.rounds)) {
    for (const round of result.rounds) {
      const cmds = (round.commands ?? []).map((c) => `${c.ok ? 'PASS' : 'FAIL'}:${c.label}`).join(', ')
      console.log(`  round ${round.round}: passed=${round.passed} cmds=[${cmds}]`
        + ` review=${round.review ? JSON.stringify(round.review.scores) : 'null'}`
        + (round.error ? ` error=${round.error.slice(0, 120)}` : ''))
    }
  }
  return result
}

// 1) 返工：任务要求与仓库测试要求不一致，首轮必失败，二轮应带反馈修好
await runCase('rework', {}, {
  task: 'Create SMOKE.txt in the repository root containing exactly: smoke-ok',
  cwd: repos.rework,
})

// 2) 超时：轮超时压到 800ms
await runCase('timeout', { roundTimeoutMs: 800 }, {
  task: 'Create notes.md with a single line: hello',
  cwd: repos.plain,
})

// 3) 无验收命令：无 package.json 的仓库，应降级为纯评审
await runCase('no-commands', {}, {
  task: 'Create notes.md with a single line: hello',
  cwd: repos.plain,
  maxRounds: 1,
})

// 4) 二进制缺失：应给出可执行的修复提示
await runCase('missing-binary', { command: 'codebuddy-missing-binary', args: [] }, {
  task: 'noop',
  cwd: repos.plain,
  maxRounds: 1,
})

// 5) 空仓库：worktree 无法建立，应给出明确说明
await runCase('empty-repo', {}, {
  task: 'noop',
  cwd: repos.empty,
  maxRounds: 1,
})

process.exit(0)
