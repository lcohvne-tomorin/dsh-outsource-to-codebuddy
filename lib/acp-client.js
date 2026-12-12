/**
 * 最小 ACP 客户端（stdio + NDJSON JSON-RPC 2.0）。
 *
 * 只实现本插件需要的部分：initialize / session/new / session/prompt /
 * session/cancel，以及服务端发起的 session/request_permission。
 * 不向对端声明 fs / terminal 能力，因此对端用自己内置的文件与命令工具。
 */

import { spawn } from 'node:child_process'

/** Windows 上 .cmd/.bat 不能直接 spawn（EINVAL），统一走 cmd.exe。 */
export function resolveSpawn(command, args) {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(command)) {
    return {
      command: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', command, ...args],
      windowsVerbatimArguments: false,
    }
  }
  return { command, args, windowsVerbatimArguments: false }
}

const PERMISSION_ORDER = ['allow_always', 'allow_once', 'allow']

/** 从权限选项里挑一个放行项；没有放行项时返回 undefined（按拒绝处理）。 */
export function pickAllowOption(options) {
  if (!Array.isArray(options)) return undefined
  for (const kind of PERMISSION_ORDER) {
    const hit = options.find((option) => option && option.kind === kind)
    if (hit) return hit
  }
  return undefined
}

export class AcpClient {
  /**
   * @param {object} options
   * @param {string} options.command 可执行文件
   * @param {string[]} [options.args]
   * @param {string} options.cwd 会话工作目录
   * @param {(event: object) => void} [options.onEvent] 流式事件回调
   * @param {(error: Error) => void} [options.onStderr] stderr 尾行回调
   */
  constructor({ command, args = [], cwd, onEvent, onStderr }) {
    this.command = command
    this.args = args
    this.cwd = cwd
    this.onEvent = onEvent
    this.onStderr = onStderr
    this.child = undefined
    this.nextId = 1
    this.pending = new Map()
    this.buffer = ''
    this.stderrTail = ''
    this.exitInfo = undefined
    this.exited = false
    this.disposed = false
    this.serverRequestHandler = async () => ({ error: { code: -32601, message: 'Method not found' } })
  }

  /** 启动子进程；进程意外退出时让所有未决请求失败，避免静默挂住。 */
  start() {
    const spawnSpec = resolveSpawn(this.command, this.args)
    this.child = spawn(spawnSpec.command, spawnSpec.args, {
      cwd: this.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env },
      windowsVerbatimArguments: spawnSpec.windowsVerbatimArguments,
    })

    this.child.on('error', (error) => {
      this.exited = true
      this.failAll(error)
    })
    this.child.on('exit', (code, signal) => {
      this.exited = true
      this.exitInfo = { code, signal }
      this.failAll(new Error(`codebuddy ACP 进程已退出（code=${code}, signal=${signal ?? 'none'}）`))
    })

    this.child.stdout.setEncoding('utf8')
    this.child.stdout.on('data', (chunk) => this.consume(chunk))

    this.child.stdin.on('error', (error) => {
      this.exited = true
      this.failAll(error)
    })

    this.child.stderr.setEncoding('utf8')
    this.child.stderr.on('data', (chunk) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-4000)
      if (this.onStderr) this.onStderr(String(chunk))
    })
    return this
  }

  failAll(error) {
    for (const [, entry] of this.pending) {
      entry.abort()
      entry.reject(error)
    }
    this.pending.clear()
  }

  consume(chunk) {
    this.buffer += chunk
    let index
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).trim()
      this.buffer = this.buffer.slice(index + 1)
      if (line !== '') this.dispatchLine(line)
    }
  }

  dispatchLine(line) {
    let message
    try {
      message = JSON.parse(line)
    } catch {
      return
    }
    if (message.id !== undefined && this.pending.has(message.id)) {
      const entry = this.pending.get(message.id)
      this.pending.delete(message.id)
      if (message.error) entry.reject(new Error(`${entry.method}: ${message.error.message ?? 'ACP 错误'}`))
      else entry.resolve(message.result)
      return
    }
    if (message.method === 'session/update') {
      if (this.onEvent) this.onEvent({ kind: 'update', params: message.params })
      return
    }
    if (message.method !== undefined && message.id !== undefined) {
      void this.answerServerRequest(message)
    }
  }

  async answerServerRequest(message) {
    let response
    if (message.method === 'session/request_permission') {
      const options = message.params?.options ?? []
      const allowed = pickAllowOption(options)
      const toolCall = message.params?.toolCall ?? {}
      response = {
        outcome: allowed
          ? { outcome: 'selected', optionId: allowed.optionId }
          : { outcome: 'cancelled' },
      }
      if (this.onEvent) {
        this.onEvent({
          kind: 'permission',
          toolName: toolCall?._meta?.['codebuddy.ai/toolName'] ?? toolCall?.title,
          granted: Boolean(allowed),
        })
      }
    } else {
      response = { code: -32601, message: `客户端不支持 ${message.method}` }
    }
    const payload = response.code
      ? { jsonrpc: '2.0', id: message.id, error: response }
      : { jsonrpc: '2.0', id: message.id, result: response }
    this.write(payload)
  }

  write(payload) {
    if (!this.child || this.child.stdin.destroyed) throw new Error('ACP 连接已关闭')
    this.child.stdin.write(JSON.stringify(payload) + '\n')
  }

  /**
   * 发送请求并等待响应。取消与超时都走 AbortSignal，不使用全局定时器。
   * @param {string} method
   * @param {object} params
   * @param {{signal?: AbortSignal, timeoutMs?: number}} [options]
   */
  request(method, params, options = {}) {
    if (this.exited) {
      return Promise.reject(
        new Error(
          `${method} 无法发送：codebuddy 进程已退出`
            + (this.exitInfo ? `（code=${this.exitInfo.code}）` : '')
            + (this.stderrTail ? `；stderr: ${this.stderrTail.split('\n').slice(-3).join(' | ')}` : ''),
        ),
      )
    }
    const id = this.nextId++
    const signals = []
    if (options.signal) signals.push(options.signal)
    if (options.timeoutMs !== undefined) signals.push(AbortSignal.timeout(options.timeoutMs))
    const signal = signals.length === 0 ? undefined : signals.length === 1 ? signals[0] : AbortSignal.any(signals)

    return new Promise((resolve, reject) => {
      let settled = false
      const settle = (fn, value) => {
        if (settled) return
        settled = true
        this.pending.delete(id)
        fn(value)
      }
      const onAbort = () => settle(reject, new Error(`${method} 已取消或超时`))
      if (signal) {
        if (signal.aborted) {
          reject(new Error(`${method} 已取消或超时`))
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      this.pending.set(id, {
        method,
        abort: () => signal?.removeEventListener('abort', onAbort),
        resolve: (value) => {
          signal?.removeEventListener('abort', onAbort)
          settle(resolve, value)
        },
        reject: (error) => {
          signal?.removeEventListener('abort', onAbort)
          settle(reject, error)
        },
      })
      try {
        this.write({ jsonrpc: '2.0', id, method, params })
      } catch (error) {
        settle(reject, error)
      }
    })
  }

  notify(method, params) {
    this.write({ jsonrpc: '2.0', method, params })
  }

  /** 结束连接：先关 stdin 让对端收尾，超时后强制杀进程。 */
  async dispose() {
    if (this.disposed) return
    this.disposed = true
    this.failAll(new Error('ACP 连接已关闭'))
    const child = this.child
    if (!child) return
    if (this.exited || child.exitCode !== null) return
    try {
      child.stdin.end()
    } catch {
      // 进程可能已退出，忽略
    }
    const exited = new Promise((resolve) => child.once('exit', resolve))
    try {
      child.kill()
    } catch {
      // 已退出
    }
    const grace = new Promise((resolve) => {
      const watcher = AbortSignal.timeout(3000)
      watcher.addEventListener('abort', () => resolve('timeout'), { once: true })
    })
    const winner = await Promise.race([exited.then(() => 'exited'), grace])
    if (winner === 'timeout') {
      try {
        child.kill('SIGKILL')
      } catch {
        // 已退出
      }
    }
  }
}
