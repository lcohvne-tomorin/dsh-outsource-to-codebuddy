// 本地冒烟：用假 ctx 驱动真实工具定义（不装进 profile 也能跑）。
// 用法：node scripts/delegate-smoke.mjs <repoDir> "<task>"
import { apply } from '../lib/index.js'

const repoDir = process.argv[2]
const task = process.argv[3] ?? 'Create a file named SMOKE.txt containing exactly: smoke-ok'

if (!repoDir) {
  console.error('usage: node scripts/delegate-smoke.mjs <repoDir> "<task>"')
  process.exit(2)
}

let registered
const ctx = {
  logger: console,
  get(name) {
    if (name === 'llm') {
      return {
        stream() {
          const payload = JSON.stringify({
            correctness: 9,
            completeness: 9,
            standards: 9,
            regressions: 9,
            verdict: 'pass',
            issues: [],
          })
          return (async function* () {
            yield { type: 'text-delta', index: 0, text: payload }
            yield { type: 'finish', reason: 'stop' }
          })()
        },
      }
    }
    return undefined
  },
  inject(names, callback) {
    callback({
      get: (name) => (name === 'tools' ? { register: (definition) => { registered = definition; return () => {} } } : undefined),
      effect: (fn) => fn(),
    })
  },
}

// CLI 从环境变量取，默认假设 codebuddy 在 PATH：
//   CODEBUDDY_CMD=codebuddy CODEBUDDY_ARGS='--acp'
const CLI = process.env.CODEBUDDY_CMD || 'codebuddy'
const CLI_ARGS = (process.env.CODEBUDDY_ARGS || '--acp').split(/\s+/).filter(Boolean)

apply(ctx, {
  command: CLI,
  args: CLI_ARGS,
})

if (!registered) {
  console.error('tool 未注册')
  process.exit(1)
}

const controller = new AbortController()
const result = await registered.execute(
  { task, cwd: repoDir, maxRounds: 1 },
  { signal: controller.signal },
)
console.log(JSON.stringify(result, null, 2))
