/**
 * 验收门槛：探测确定性命令并在工作树里执行。
 *
 * 顺序：package.json 的 test / lint / build / typecheck（按包管理器选 runner），
 * 再看常见语言的默认命令；全部探测不到时返回空列表，由调用方降级为纯评审。
 */

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'

const SCRIPT_ORDER = ['test', 'lint', 'typecheck', 'build']

function detectPackageManager(dir) {
  if (existsSync(path.join(dir, 'pnpm-lock.yaml'))) return 'pnpm'
  if (existsSync(path.join(dir, 'yarn.lock'))) return 'yarn'
  return 'npm'
}

/**
 * 探测验收命令。
 * @param {string} dir 工作树目录
 * @returns {Promise<{source: string, commands: Array<{label: string, command: string, args: string[]}>}>}
 */
export async function detectAcceptanceCommands(dir) {
  const commands = []
  const manifestPath = path.join(dir, 'package.json')
  if (existsSync(manifestPath)) {
    try {
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
      const scripts = manifest.scripts ?? {}
      const pm = detectPackageManager(dir)
      for (const name of SCRIPT_ORDER) {
        if (typeof scripts[name] === 'string' && scripts[name].trim() !== '') {
          commands.push(
            pm === 'npm'
              ? { label: `npm run ${name}`, command: 'npm', args: ['run', name, '--silent'] }
              : { label: `${pm} run ${name}`, command: pm, args: ['run', name] },
          )
        }
      }
    } catch {
      // package.json 解析失败：继续探测语言默认命令
    }
  }

  if (commands.length === 0) {
    if (existsSync(path.join(dir, 'Cargo.toml'))) {
      commands.push({ label: 'cargo test', command: 'cargo', args: ['test', '--quiet'] })
    } else if (existsSync(path.join(dir, 'go.mod'))) {
      commands.push({ label: 'go test ./...', command: 'go', args: ['test', './...'] })
    } else if (existsSync(path.join(dir, 'pyproject.toml')) || existsSync(path.join(dir, 'pytest.ini'))) {
      commands.push({ label: 'pytest', command: 'pytest', args: ['-q'] })
    }
  }

  return { source: commands.length === 0 ? 'none' : 'detected', commands }
}

const OUTPUT_LIMIT = 6000

/** 在 PATH（含 extraPath）里按 PATHEXT 找到真正可执行的文件。 */
export function findExecutable(command, extraPath) {
  if (path.isAbsolute(command) || command.includes('/') || command.includes('\\')) return command
  const pathValue = [extraPath, process.env.PATH].filter(Boolean).join(path.delimiter)
  // Windows 上不带扩展名的同名文件（如 npm 的 bash 脚本）多半是 POSIX 入口，
  // cmd 无法执行，所以只认 PATHEXT 里的可执行扩展。
  const extensions = process.platform === 'win32' ? ['.cmd', '.exe', '.bat', '.com'] : ['']
  for (const dir of pathValue.split(path.delimiter)) {
    if (dir === '') continue
    for (const extension of extensions) {
      const candidate = path.join(dir, command + extension)
      if (existsSync(candidate)) return candidate
    }
  }
  return command
}

/** Windows 的 .cmd/.bat 不能直接 execFile，统一走 cmd.exe 包装。 */
function spawnSpec(resolved, args) {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(resolved)) {
    return { command: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', resolved, ...args] }
  }
  return { command: resolved, args }
}

/** 单条命令执行；超时与取消都通过 AbortSignal 传递。 */
export async function runAcceptanceCommand({ command, args, cwd, timeoutMs, signal, extraPath }) {
  const startedAt = Date.now()
  const signals = [AbortSignal.timeout(timeoutMs)]
  if (signal) signals.push(signal)
  const combined = AbortSignal.any(signals)
  // 验收命令（npm/pnpm 等）常与 codebuddy 的 node 同目录；把它补进 PATH，
  // 避免宿主 PATH 与用户终端不一致导致「找不到 npm」。
  const env = extraPath
    ? { ...process.env, PATH: `${extraPath}${path.delimiter}${process.env.PATH ?? ''}` }
    : process.env
  const resolved = findExecutable(command, extraPath)
  const spec = spawnSpec(resolved, args)
  try {
    const { stdout, stderr } = await new Promise((resolve, reject) => {
      execFile(
        spec.command,
        spec.args,
        { cwd, env, maxBuffer: 16 * 1024 * 1024, windowsHide: true, signal: combined, shell: false },
        (error, stdout, stderr) => {
          if (error) {
            const failure = new Error(error.message)
            failure.stdout = stdout
            failure.stderr = stderr
            failure.exitCode = error.code
            reject(failure)
            return
          }
          resolve({ stdout, stderr })
        },
      )
    })
    return {
      ok: true,
      exitCode: 0,
      output: tail(String(stdout) + String(stderr)),
      durationMs: Date.now() - startedAt,
    }
  } catch (error) {
    return {
      ok: false,
      exitCode: typeof error.exitCode === 'number' ? error.exitCode : -1,
      output: tail(String(error.stdout ?? '') + String(error.stderr ?? '') + `\n${error.message}`),
      durationMs: Date.now() - startedAt,
      timedOut: combined.aborted,
    }
  }
}

function tail(text) {
  const trimmed = text.trim()
  return trimmed.length > OUTPUT_LIMIT ? '…（输出已截断）\n' + trimmed.slice(-OUTPUT_LIMIT) : trimmed
}

/** 依次执行全部验收命令，遇到失败仍继续跑完，便于一次看全问题。 */
export async function runAcceptancePlan({ commands, cwd, timeoutMs, signal, extraPath }) {
  const results = []
  for (const item of commands) {
    const result = await runAcceptanceCommand({
      command: item.command,
      args: item.args,
      cwd,
      timeoutMs,
      signal,
      extraPath,
    })
    results.push({ label: item.label, ...result })
  }
  return { ok: results.every((item) => item.ok), results }
}
