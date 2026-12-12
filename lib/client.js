/* dsh-outsource-to-codebuddy — client 半（浏览器 bundle）
 *
 * 在本轮回复末尾（conversation.chat.turnTail，工具折叠组之外）渲染一张外包状态卡：
 * 只有该轮真跑过 codebuddy_delegate 时才出现，显示状态、模型、轮次、耗时与用量。
 *
 * 规范要点（标准 §2/§3.6）：
 *   - 纯 JS + React.createElement，禁止 JSX / import。
 *   - 颜色只走 --dsw-* / --dsh-* token；类名与 data-* 一律 cbd- 前缀。
 *   - 注册走 ctx.slots.inject/register，卸载时清理样式与注册。
 */

window.__ModuleLoader__.load({
  id: 'dsh-outsource-to-codebuddy',
  factory: (require) => {
    'use strict'
    var module = { exports: {} }
    var exports = module.exports
    var React = require('react')

    var TOOL_NAME = 'codebuddy_delegate'
    // 诊断开关；交付构建保持 false。
    var DEBUG = false

    var CSS = [
      '.cbd-card{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.5;margin:8px 0}',
      '.cbd-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.cbd-title{font-weight:600;font-size:13px}',
      '.cbd-badge{font-size:11px;padding:1px 8px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary)}',
      '.cbd-badge[data-state="passed"]{color:var(--dsw-alias-state-success-primary);border-color:var(--dsw-alias-state-success-primary)}',
      '.cbd-badge[data-state="rework-needed"]{color:var(--dsw-alias-state-warn-primary);border-color:var(--dsw-alias-state-warn-primary)}',
      '.cbd-badge[data-state="timeout"],.cbd-badge[data-state="error"]{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary)}',
      '.cbd-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(132px,1fr));gap:6px 12px}',
      '.cbd-cell{display:flex;flex-direction:column;gap:1px;min-width:0}',
      '.cbd-cell-label{font-size:11px;color:var(--dsw-alias-label-tertiary)}',
      '.cbd-cell-value{font-size:12px;color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.cbd-cell-value[data-muted="true"]{color:var(--dsw-alias-label-tertiary)}',
      '.cbd-more{margin-top:2px}',
      '.cbd-more>summary{cursor:pointer;font-size:12px;color:var(--dsw-alias-label-secondary);min-height:32px;display:flex;align-items:center}',
      '.cbd-round{display:flex;flex-direction:column;gap:2px;padding:6px 0;border-top:1px dashed var(--dsw-alias-border-l1)}',
      '.cbd-round-title{font-size:12px;font-weight:600}',
      '.cbd-line{font-size:12px;color:var(--dsw-alias-label-secondary);font-family:var(--dsh-mono,ui-monospace,monospace);white-space:pre-wrap;word-break:break-word}',
      '.cbd-error{font-size:12px;color:var(--dsw-alias-state-error-primary)}',
    ].join('')

    function injectCss() {
      var tagId = 'dsh-outsource-to-codebuddy/ui.css'
      if (document.querySelector('style[data-plugin-css=' + JSON.stringify(tagId) + ']') !== null) return
      var tag = document.createElement('style')
      tag.dataset.plugin = 'dsh-outsource-to-codebuddy'
      tag.dataset.pluginCss = tagId
      tag.textContent = CSS
      document.head.appendChild(tag)
    }

    function removeCss() {
      var tag = document.querySelector('style[data-plugin-css=' + JSON.stringify('dsh-outsource-to-codebuddy/ui.css') + ']')
      if (tag) tag.remove()
    }

    var STATUS_TEXT = {
      passed: '已通过',
      'rework-needed': '需返工',
      timeout: '超时',
      error: '失败',
      failed: '失败',
    }

    /** 从工具结果内容里取结构化 JSON（没有就返回 null）。 */
    function parseContent(content) {
      if (!Array.isArray(content)) return null
      for (var i = 0; i < content.length; i += 1) {
        var item = content[i]
        if (item && item.type === 'text' && typeof item.text === 'string') {
          try {
            return JSON.parse(item.text)
          } catch (error) {
            return null
          }
        }
      }
      return null
    }

    /** 兼容不同层的节点包装：直接节点或 { node } 包装。 */
    function unwrap(viewNode) {
      if (!viewNode || typeof viewNode !== 'object') return null
      if (typeof viewNode.kind === 'string') return viewNode
      if (viewNode.node && typeof viewNode.node.kind === 'string') return viewNode.node
      return null
    }

    function formatDuration(ms) {
      if (typeof ms !== 'number' || !isFinite(ms) || ms <= 0) return '不可用'
      if (ms < 1000) return ms + ' ms'
      if (ms < 60000) return (ms / 1000).toFixed(1) + ' s'
      var minutes = Math.floor(ms / 60000)
      var seconds = Math.round((ms % 60000) / 1000)
      return minutes + ' 分 ' + seconds + ' 秒'
    }

    function cell(label, value, muted) {
      return React.createElement('div', { className: 'cbd-cell' },
        React.createElement('span', { className: 'cbd-cell-label' }, label),
        React.createElement('span', {
          className: 'cbd-cell-value',
          'data-muted': muted ? 'true' : 'false',
          title: typeof value === 'string' ? value : undefined,
        }, value))
    }

    function roundRow(item) {
      var commands = Array.isArray(item.commands) ? item.commands : []
      var review = item.review
      var lines = commands.map(function (command) {
        return (command.ok ? '✓ ' : '✗ ') + command.label
          + '（exit ' + command.exitCode + '，' + formatDuration(command.durationMs) + '）'
      })
      if (review && review.scores) {
        lines.push('评审 ' + ['correctness', 'completeness', 'standards', 'regressions']
          .map(function (key) { return key + ':' + review.scores[key] }).join('  '))
      }
      if (review && Array.isArray(review.issues)) {
        review.issues.slice(0, 4).forEach(function (issue) { lines.push('· ' + issue) })
      }
      if (review && review.error) lines.push('评审不可用：' + review.error)
      if (item.error) lines.push('错误：' + item.error)
      return React.createElement('div', { className: 'cbd-round', key: 'round-' + item.round },
        React.createElement('span', { className: 'cbd-round-title' },
          '第 ' + item.round + ' 轮 · ' + (item.passed ? '通过' : '未通过') + ' · ' + formatDuration(item.durationMs)),
        lines.length === 0
          ? React.createElement('span', { className: 'cbd-line' }, '无命令记录')
          : lines.map(function (line, index) {
            return React.createElement('span', { className: 'cbd-line', key: 'line-' + index }, line)
          }))
    }

    /** 卡片主体：结果态。 */
    function CardBody(result) {
      var status = result.status || 'failed'
      var rounds = Array.isArray(result.rounds) ? result.rounds : []
      var lastRound = rounds.length > 0 ? rounds[rounds.length - 1] : null
      var roundUsage = lastRound && lastRound.usage ? lastRound.usage : {}
      var totalUsage = result.usage || {}

      var tokenText = '不可用'
      if (typeof totalUsage.totalTokens === 'number') {
        var parts = [totalUsage.totalTokens.toLocaleString('zh-CN') + ' tok']
        if (typeof totalUsage.promptTokens === 'number' || typeof totalUsage.completionTokens === 'number') {
          parts.push('入 ' + (totalUsage.promptTokens ?? 0).toLocaleString('zh-CN')
            + ' / 出 ' + (totalUsage.completionTokens ?? 0).toLocaleString('zh-CN'))
        }
        tokenText = parts.join('（') + (parts.length > 1 ? '）' : '')
      } else if (typeof roundUsage.contextUsed === 'number' && typeof roundUsage.contextSize === 'number' && roundUsage.contextSize > 0) {
        tokenText = roundUsage.contextUsed + ' / ' + roundUsage.contextSize + ' 上下文'
      }

      var cacheText = '不可用'
      if (typeof totalUsage.cacheHitRate === 'number') {
        cacheText = totalUsage.cacheHitRate + '%'
        if (typeof totalUsage.cacheHitTokens === 'number') {
          cacheText += '（命中 ' + totalUsage.cacheHitTokens.toLocaleString('zh-CN')
            + ' / 未命中 ' + (totalUsage.cacheMissTokens ?? 0).toLocaleString('zh-CN') + '）'
        }
      }

      // 服务端记录了真实扣费：credit 是实际扣的分，originalCredit 是不打折的原价。
      // 免费模型 credit 为 0 但原价照记，两者都显示才不至于误导。
      // 服务端返回的是浮点，展示前收敛到两位小数，避免 1.2500000000000002 这类误差。
      var roundCredit = function (value) {
        return Math.round(value * 100) / 100
      }
      var creditText = '不可用'
      if (typeof totalUsage.credit === 'number') {
        creditText = roundCredit(totalUsage.credit) + ' 积分'
        if (typeof totalUsage.originalCredit === 'number' && totalUsage.originalCredit > 0) {
          creditText += '（原价 ' + roundCredit(totalUsage.originalCredit) + '）'
        }
      } else if (result.creditRate) {
        creditText = '约 ' + result.creditRate
      }

      var worktree = result.worktree && result.worktree.path ? result.worktree.path : '已清理'
      var baselineBroken = result.acceptance && Array.isArray(result.acceptance.baselineBroken)
        ? result.acceptance.baselineBroken
        : []
      return React.createElement('div', { className: 'cbd-card', 'data-state': status },
        React.createElement('div', { className: 'cbd-head' },
          React.createElement('span', { className: 'cbd-title' }, 'CodeBuddy 外包'),
          React.createElement('span', {
            className: 'cbd-badge',
            'data-state': status,
            'aria-label': '状态：' + (STATUS_TEXT[status] || status),
          }, (STATUS_TEXT[status] || status) + (rounds.length > 0 ? ' · ' + rounds.length + ' 轮' : ''))),
        React.createElement('div', { className: 'cbd-grid' },
          cell('工作状态', STATUS_TEXT[status] || status),
          cell('工作模型', result.model ? result.model : '默认模型', !result.model),
          cell('使用积分', creditText, creditText === '不可用'),
          cell('Token 消耗', tokenText, tokenText === '不可用'),
          cell('缓存命中', cacheText, cacheText === '不可用'),
          cell('工作时间', formatDuration(result.elapsedMs))),
        result.message ? React.createElement('span', { className: 'cbd-error' }, String(result.message).slice(0, 300)) : null,
        React.createElement('details', { className: 'cbd-more' },
          React.createElement('summary', null, '查看每轮验收与评审'),
          React.createElement('div', { className: 'cbd-grid', style: { marginTop: '6px' } },
            cell('工作树', worktree),
            cell('验收来源', result.acceptance && result.acceptance.source ? result.acceptance.source : '不可用'),
            cell('额度用量', typeof totalUsage.quotaPercent === 'number' ? totalUsage.quotaPercent + '%' : '不可用',
              typeof totalUsage.quotaPercent !== 'number')),
          rounds.length === 0
            ? React.createElement('span', { className: 'cbd-line' }, '没有轮次记录')
            : rounds.map(roundRow),
          baselineBroken.length === 0
            ? null
            : React.createElement('span', { className: 'cbd-line' },
              '基线已失败（不参与判定）：' + baselineBroken.join('；'))))
    }

    /** 只在「本轮」的 codebuddy_delegate 结果里取值。
     *
     * 不依赖 location.turn（实测是对象不是数字）：用序号归属判断——
     * 本轮 tail 的 seq 之前、且最近一条用户消息之后，才算本轮的调用。
     * 用户消息在真实数据里是外层 kind=user 的节点（不一定有 data.root），
     * 所以两种形状都要认。
     */
    function selectDelegation(snapshot, tailSeq) {
      if (!snapshot || !Array.isArray(snapshot.order)) return null
      if (typeof tailSeq !== 'number') return null
      var lastUserSeq = -1
      var picked = null
      for (var i = 0; i < snapshot.order.length; i += 1) {
        var view
        try {
          view = snapshot.nodes.get(snapshot.order[i])
        } catch (error) {
          continue
        }
        if (!view) continue
        var root = view.data && view.data.root ? view.data.root : null
        var seq = typeof view.anchorSeq === 'number'
          ? view.anchorSeq
          : (root && typeof root.seq === 'number' ? root.seq : null)

        var isUserMessage = view.kind === 'user' || (root !== null && root.kind === 'user')
        if (isUserMessage) {
          // 只有本轮 tail 之前的用户消息才是本轮的起点；之后的属于下一轮，
          // 不能拿来清空已选中的结果。
          if (typeof seq === 'number' && seq <= tailSeq) {
            lastUserSeq = Math.max(lastUserSeq, seq)
            picked = null
          }
          continue
        }
        if (root === null || root.name !== TOOL_NAME || seq === null) continue
        if (seq > tailSeq) continue
        if (seq < lastUserSeq) continue
        var parsed = parseContent(root.content)
        if (parsed) picked = JSON.stringify(parsed)
      }
      return picked
    }

    /** 诊断：把 tail 序号与真实节点序号并排打出来。 */
    function describeTurn(snapshot, tailSeq) {
      var parts = ['tailSeq=' + String(tailSeq)]
      if (!snapshot || !Array.isArray(snapshot.order)) return parts.join(' ')
      var seen = 0
      for (var i = 0; i < snapshot.order.length && seen < 3; i += 1) {
        var view
        try {
          view = snapshot.nodes.get(snapshot.order[i])
        } catch (error) {
          continue
        }
        if (!view) continue
        var root = view.data && view.data.root ? view.data.root : null
        if (!root || root.name !== TOOL_NAME) continue
        parts.push('[anchorSeq=' + String(view.anchorSeq) + ' root.seq=' + String(root.seq) + ']')
        seen += 1
      }
      return parts.join(' ')
    }

    /** 本轮回复末尾的外包汇总卡；本轮没有外包调用时不渲染。 */
    function TurnTailCard(props) {
      try {
        var json = props.useChat(function (snapshot) {
          return selectDelegation(snapshot, props.seq)
        })
        if (typeof json !== 'string' || json === '') {
          if (!DEBUG) return null
          var info = props.useChat(function (snapshot) {
            return describeTurn(snapshot, props.seq)
          })
          return React.createElement('div', { className: 'cbd-card', 'data-debug': '1' },
            React.createElement('span', { className: 'cbd-line' }, String(info)))
        }
        return CardBody(JSON.parse(json))
      } catch (error) {
        return React.createElement('div', { className: 'cbd-card', 'data-debug': 'error' },
          React.createElement('span', { className: 'cbd-line' }, 'cbd-debug error: ' + String(error && error.message)))
      }
    }

    exports.name = 'dsh-outsource-to-codebuddy'
    // 声明依赖 slots：Cordis 会等服务就绪后再调用 apply，避免早跑时拿不到 slots 而静默放弃注册。
    exports.inject = ['slots']

    exports.apply = function apply(ctx) {
      injectCss()
      ctx.effect(function () {
        var slots = ctx.get('slots')
        if (slots === undefined) {
          console.warn('[dsh-outsource-to-codebuddy] slots 服务缺失，状态卡未注册')
          return function () { removeCss() }
        }
        var off = slots.inject('conversation.chat.turnTail', function () {
          return slots.register(
            { name: 'conversation.chat.turnTail', id: 'codebuddy-delegate-tail', order: 20 },
            TurnTailCard)
        })
        return function () {
          try { off() } catch (error) { /* 已卸载 */ }
          removeCss()
        }
      }, 'dsh-outsource-to-codebuddy: turn tail')
    }

    return module.exports
  },
})
