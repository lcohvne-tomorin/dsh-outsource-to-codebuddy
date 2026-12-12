/**
 * Git worktree 隔离：外包任务在独立工作树里执行，失败时保留现场，成功时按需回收。
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync } from 'node:fs'
import path from 'node:path'

const run = promisify(execFile)

/** 在指定目录执行 git，返回 stdout（去尾空白）。 */
export async function git(cwd, args, options = {}) {
  const { stdout } = await run('git', ['-C', cwd, ...args], {
    cwd,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
    signal: options.signal,
  })
  return String(stdout ?? '').trimEnd()
}

/** 目标目录是否位于 git 工作区内；返回仓库根目录。 */
export async function resolveRepoRoot(cwd) {
  try {
    return await git(cwd, ['rev-parse', '--show-toplevel'])
  } catch (error) {
    throw new Error(`目标目录不是 git 仓库，无法做 worktree 隔离：${cwd}`)
  }
}

/** 取当前 HEAD 的短哈希，用于命名分支。 */
export async function headShort(cwd) {
  return git(cwd, ['rev-parse', '--short', 'HEAD'])
}

/**
 * 建一个隔离工作树。
 * @param {{repoRoot: string, runId: string, baseRef?: string}} options
 */
export async function createWorktree({ repoRoot, runId, baseRef }) {
  const parent = path.join(repoRoot, '.dsh-codebuddy-worktrees')
  const worktreePath = path.join(parent, runId)
  const branch = `dsh-cb/${runId}`
  if (existsSync(worktreePath)) {
    throw new Error(`工作树路径已存在，拒绝覆盖：${worktreePath}`)
  }
  await run('git', ['-C', repoRoot, 'worktree', 'add', '-b', branch, worktreePath, baseRef ?? 'HEAD'], {
    cwd: repoRoot,
    windowsHide: true,
  })
  return { worktreePath, branch }
}

/** 工作树里相对基线的改动概览（未提交改动 + 未跟踪文件）。 */
export async function describeChanges(worktreePath, baseRef = 'HEAD') {
  const status = await git(worktreePath, ['status', '--porcelain'])
  const files = status
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
  const numstat = await git(worktreePath, ['diff', '--numstat', baseRef]).catch(() => '')
  const untracked = files.filter((line) => line.startsWith('?? ')).map((line) => line.slice(3))
  return { files, numstat, untracked }
}

/** 生成给评审看的 diff 文本（有界）：已跟踪改动 + 未跟踪文件正文。 */
export async function collectDiff(worktreePath, maxBytes = 120000) {
  const tracked = await git(worktreePath, ['diff', '--no-color', 'HEAD']).catch(() => '')
  const untrackedList = (await git(worktreePath, ['ls-files', '--others', '--exclude-standard']).catch(() => ''))
    .split('\n')
    .filter((line) => line.trim() !== '')
  const chunks = [tracked]
  for (const file of untrackedList.slice(0, 20)) {
    const abs = path.join(worktreePath, file)
    if (!existsSync(abs)) continue
    const { readFile } = await import('node:fs/promises')
    const text = await readFile(abs, 'utf8').catch(() => '')
    chunks.push(`--- 新文件 ${file} ---\n${text}`)
  }
  let text = chunks.filter((chunk) => chunk.trim() !== '').join('\n')
  if (text.length > maxBytes) text = text.slice(0, maxBytes) + '\n…（diff 已截断）'
  return { text, untrackedCount: untrackedList.length }
}

/** 删除工作树与其分支（仅成功路径按需调用）。 */
export async function removeWorktree({ repoRoot, worktreePath, branch, force = true }) {
  const args = ['worktree', 'remove', worktreePath]
  if (force) args.push('--force')
  await run('git', ['-C', repoRoot, ...args], { cwd: repoRoot, windowsHide: true })
  await run('git', ['-C', repoRoot, 'branch', '-D', branch], { cwd: repoRoot, windowsHide: true }).catch(() => '')
}
