import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  clearCommandLog,
  recentCommands,
  runGit,
  setCommandObserver,
  type CommandLogEntry,
} from '../../src/git/runner.ts'
import { cleanup, initRepo } from '../helpers/repo.ts'

/**
 * 命令观察者（服务端排障日志的 `git.command` 事件就挂在它上面）。
 *
 * 三条硬约束：
 * 1. 每条命令 record **之后**回调一次，拿到的是完整 CommandLogEntry；
 * 2. `setCommandObserver(null)` 之后不再回调；
 * 3. 观察者抛错**绝不能**影响 git 调用结果（也不能让后面的观察中断）。
 */

const dirs: string[] = []
const track = <T>(d: T): T => (dirs.push(d as unknown as string), d)

beforeEach(() => {
  setCommandObserver(null)
  clearCommandLog()
})

afterEach(() => {
  setCommandObserver(null)
})

afterAll(() => cleanup(...dirs))

const onlyLabel = (entries: CommandLogEntry[], label: string) =>
  entries.filter((e) => e.label === label)

describe('setCommandObserver', () => {
  it('每条命令记录之后回调一次，拿到完整的 Entry', async () => {
    const dir = track(initRepo())
    const seen: CommandLogEntry[] = []
    setCommandObserver((entry) => seen.push(entry))

    const result = await runGit(['rev-parse', 'HEAD'], { cwd: dir, label: 'observer-ok' })

    expect(result.code).toBe(0)
    expect(result.timedOut).toBe(false)
    const mine = onlyLabel(seen, 'observer-ok')
    expect(mine).toHaveLength(1)
    expect(mine[0]).toMatchObject({
      label: 'observer-ok',
      cwd: dir,
      code: 0,
      timedOut: false,
      args: ['rev-parse', 'HEAD'],
    })
    expect(mine[0]!.ms).toBeGreaterThanOrEqual(0)
    expect(mine[0]!.at).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    // 观察者看到的与命令日志里是同一份事实（顺序上也一致）
    expect(onlyLabel([...recentCommands()], 'observer-ok')).toHaveLength(1)
  })

  it('setCommandObserver(null) 取消回调', async () => {
    const dir = track(initRepo())
    const seen: CommandLogEntry[] = []
    setCommandObserver((entry) => seen.push(entry))
    await runGit(['rev-parse', 'HEAD'], { cwd: dir, label: 'observer-before-null' })
    expect(onlyLabel(seen, 'observer-before-null')).toHaveLength(1)

    setCommandObserver(null)
    await runGit(['rev-parse', 'HEAD'], { cwd: dir, label: 'observer-after-null' })
    expect(onlyLabel(seen, 'observer-after-null')).toHaveLength(0)
    // 命令日志本身照记（关掉的只是观察者，不是命令记录）
    expect(onlyLabel([...recentCommands()], 'observer-after-null')).toHaveLength(1)
  })

  it('观察者抛错不影响 git 结果，也不中断后续命令的观察', async () => {
    const dir = track(initRepo())
    let calls = 0
    setCommandObserver(() => {
      calls += 1
      throw new Error('观察者炸了（模拟日志写盘失败）')
    })

    // 成功的命令：依旧成功，stdout 正常
    const ok = await runGit(['rev-parse', 'HEAD'], { cwd: dir, label: 'observer-throw-ok' })
    expect(ok.code).toBe(0)
    expect(ok.timedOut).toBe(false)
    expect(ok.stdout.trim()).toMatch(/^[0-9a-f]{40}$/)

    // 失败的命令：退出码照实返回，不会被观察者吞掉/改写
    const bad = await runGit(['log', '--verify-nonexistent-flag'], {
      cwd: dir,
      label: 'observer-throw-bad',
    })
    expect(bad.code).not.toBe(0)

    // 两次都回调了（第一次抛错没有把观察者卸掉）
    expect(calls).toBe(2)
    expect(onlyLabel([...recentCommands()], 'observer-throw-ok')).toHaveLength(1)
    expect(onlyLabel([...recentCommands()], 'observer-throw-bad')).toHaveLength(1)
  })

  it('后设置的观察者覆盖先设置的', async () => {
    const dir = track(initRepo())
    const first: CommandLogEntry[] = []
    const second: CommandLogEntry[] = []
    setCommandObserver((entry) => first.push(entry))
    setCommandObserver((entry) => second.push(entry))

    await runGit(['rev-parse', 'HEAD'], { cwd: dir, label: 'observer-replace' })

    expect(onlyLabel(first, 'observer-replace')).toHaveLength(0)
    expect(onlyLabel(second, 'observer-replace')).toHaveLength(1)
  })
})
