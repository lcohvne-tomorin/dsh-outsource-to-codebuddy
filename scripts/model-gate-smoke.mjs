// 升档闸门离线自检：倍率解析与候选排序。
import { parseRate, upgradeCandidates } from '../lib/index.js'

const cases = [
  ['x0.29 credits', 0.29],
  ['x0.00 credits', 0],
  ['x1.62 credits', 1.62],
  ['x0.11 credits', 0.11],
  ['', null],
  [undefined, null],
  ['free', null],
]
for (const [input, expected] of cases) {
  const actual = parseRate(input)
  if (actual !== expected) throw new Error(`parseRate(${JSON.stringify(input)}) = ${actual}，期望 ${expected}`)
}

const options = [
  { value: 'free', _meta: { credits: 'x0.00 credits' } },
  { value: 'cheap', _meta: { credits: 'x0.08 credits' } },
  { value: 'mid', _meta: { credits: 'x0.29 credits' } },
  { value: 'high', _meta: { credits: 'x0.69 credits' } },
  { value: 'top', _meta: { credits: 'x1.62 credits' } },
  { value: 'nominal', _meta: {} },
]

const fromFree = upgradeCandidates(options, 'free')
if (fromFree.map((item) => item.id).join(',') !== 'cheap,mid,high') {
  throw new Error('从免费模型升档的候选顺序错误：' + JSON.stringify(fromFree))
}
const fromMid = upgradeCandidates(options, 'mid')
if (fromMid.map((item) => item.id).join(',') !== 'high,top') {
  throw new Error('从标准档升档的候选错误：' + JSON.stringify(fromMid))
}
const fromTop = upgradeCandidates(options, 'top')
if (fromTop.length !== 0) throw new Error('顶档不应再有升档候选')
const unknown = upgradeCandidates(options, 'missing')
if (unknown.length !== 0) throw new Error('未知模型不应给出候选')

console.log('model gate smoke ok:', JSON.stringify({
  parseRate: cases.length,
  fromFree: fromFree.map((item) => `${item.id}:${item.rate}`),
  fromMid: fromMid.map((item) => `${item.id}:${item.rate}`),
}))
