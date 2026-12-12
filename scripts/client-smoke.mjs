// client 半离线自检：假 window/document 下加载 bundle，断言 turnTail 注册与渲染。
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

let captured
const styleTags = []
const fakeDocument = {
  querySelector: () => null,
  createElement: () => ({ dataset: {}, textContent: '' }),
  head: { appendChild: (tag) => styleTags.push(tag) },
}
const fakeReact = {
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
}
const fakeWindow = {
  __ModuleLoader__: {
    load: (spec) => {
      captured = spec
    },
  },
}

const factory = new Function('window', 'document', 'require', `${source}\nreturn window.__ModuleLoader__.load`)
factory(fakeWindow, fakeDocument, (name) => {
  if (name === 'react') return fakeReact
  throw new Error(`unexpected require: ${name}`)
})

const spec = captured
if (!spec || spec.id !== 'dsh-outsource-to-codebuddy') throw new Error('模块 id 不匹配')

const mod = spec.factory((name) => {
  if (name === 'react') return fakeReact
  throw new Error(`unexpected require: ${name}`)
})

const registrations = []
const ctx = {
  get: (name) => (name === 'slots' ? {
    inject: (owner, callback) => {
      callback()
      return () => {}
    },
    register: (options, component) => {
      registrations.push({ options, component })
      return () => {}
    },
  } : undefined),
  effect: (fn) => fn(),
}

mod.apply(ctx)

if (mod.inject.join(',') !== 'slots') throw new Error('client inject 声明应为 slots')
if (registrations.length !== 1) throw new Error(`期望 1 个注册，实际 ${registrations.length}`)
const [entry] = registrations
if (entry.options.name !== 'conversation.chat.turnTail' || entry.options.id !== 'codebuddy-delegate-tail') {
  throw new Error('注册槽位或 id 不正确：' + JSON.stringify(entry.options))
}
if (styleTags.length !== 1 || !String(styleTags[0].textContent).includes('cbd-card')) {
  throw new Error('样式未注入')
}

function render(node) {
  if (node === null || node === undefined || typeof node === 'string') return node
  if (Array.isArray(node)) return node.map(render)
  if (typeof node.type === 'function') return render(node.type(node.props))
  return { type: node.type, props: node.props, children: (node.children ?? []).map(render) }
}

const resultJson = {
  ok: true,
  status: 'passed',
  model: 'hy4flash-free',
  creditRate: 'x0.00 credits',
  elapsedMs: 121414,
  usage: {
    promptTokens: 29186,
    completionTokens: 47,
    totalTokens: 29233,
    cacheHitTokens: 28800,
    cacheMissTokens: 386,
    cacheHitRate: 99,
    credit: 1.2500000000000002,
    originalCredit: 0.5200000000000001,
    quotaPercent: 8,
    messages: 3,
  },
  rounds: [{
    round: 1,
    passed: true,
    durationMs: 118029,
    usage: { contextUsed: 0, contextSize: 960000, totalTokens: 29233, cacheHitRate: 99 },
    commands: [{ label: 'npm run test', ok: true, exitCode: 0, durationMs: 562 }],
    review: { scores: { correctness: 10, completeness: 10, standards: 10, regressions: 10 }, issues: [] },
  }],
  acceptance: { source: 'detected', baselineBroken: ['npm run test'], effective: [] },
  worktree: null,
}

const toolResultNode = {
  anchorSeq: 200,
  kind: 'tool-call',
  data: {
    root: {
      kind: 'tool-result',
      name: 'codebuddy_delegate',
      seq: 201,
      content: [{ type: 'text', text: JSON.stringify(resultJson) }],
    },
  },
}
// 真实数据里用户消息是外层 kind=user 的节点，不一定带 data.root
const userNode = { anchorSeq: 100, kind: 'user' }
const fakeSnapshot = {
  order: ['user-1', 'call-1'],
  nodes: { get: (key) => (key === 'call-1' ? toolResultNode : key === 'user-1' ? userNode : undefined) },
  locations: { getTurn: () => ['turn-process'] },
}

function propsFor(snapshot, seq) {
  return {
    seq,
    turn: { turn: 1 },
    openFile: () => {},
    useChat: (selector) => selector(snapshot),
  }
}

const withResult = render(entry.component(propsFor(fakeSnapshot, 300)))
const text = JSON.stringify(withResult)
for (const expected of ['已通过', 'hy4flash-free', '1.25 积分（原价 0.52）', '29,233', '99%', '8%', '2 分 1 秒', 'npm run test']) {
  if (!text.includes(expected)) throw new Error(`卡片缺少：${expected}`)
}

/** 诊断构建（DEBUG=true）会把不匹配的情况渲染成 tailSeq=… 的诊断行，视同「不渲染卡片」。 */
function isNoCard(node) {
  if (node === null || node === undefined) return true
  return JSON.stringify(node).includes('tailSeq=')
}

// 本轮还没有这次调用（tail 序号更早）
if (!isNoCard(entry.component(propsFor(fakeSnapshot, 150)))) {
  throw new Error('调用发生在 tail 之后时不应渲染')
}

// 这次调用属于上一轮：之后又出现了新的用户消息
const nextTurnSnapshot = {
  order: ['user-1', 'call-1', 'user-2'],
  nodes: {
    get: (key) => (key === 'call-1' ? toolResultNode
      : key === 'user-1' ? userNode
        : { anchorSeq: 250, kind: 'user' }),
  },
  locations: { getTurn: () => [] },
}
if (!isNoCard(entry.component(propsFor(nextTurnSnapshot, 300)))) {
  throw new Error('上一轮的调用不应出现在本轮末尾')
}

// 两轮的真实形态：第 1 轮有外包，第 2 轮没有
const twoTurns = {
  order: ['user-1', 'call-1', 'user-2', 'assistant-2'],
  nodes: {
    get: (key) => ({
      'user-1': userNode,
      'call-1': toolResultNode,
      'user-2': { anchorSeq: 250, kind: 'user' },
      'assistant-2': { anchorSeq: 260, kind: 'assistant-step' },
    })[key],
  },
  locations: { getTurn: () => [] },
}
// 第 1 轮的 tail：在用户消息 250 之前
const firstTurn = render(entry.component(propsFor(twoTurns, 220)))
if (!JSON.stringify(firstTurn).includes('已通过')) {
  throw new Error('第 1 轮末尾应显示卡片')
}
// 第 2 轮的 tail：用户消息之后不应再出现上一轮的卡片
if (!isNoCard(entry.component(propsFor(twoTurns, 320)))) {
  throw new Error('第 2 轮末尾不应出现上一轮的卡片')
}

// tail 序号缺失时不渲染
if (!isNoCard(entry.component(propsFor(fakeSnapshot, undefined)))) {
  throw new Error('tail 序号缺失时不应渲染')
}

console.log('client smoke ok:', JSON.stringify({
  id: spec.id,
  slot: entry.options.name,
  inject: mod.inject,
  styleTags: styleTags.length,
}))
