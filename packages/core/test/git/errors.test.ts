import { describe, expect, it } from 'vitest'
import { classifyError } from '../../src/git/errors.ts'
import { deriveStatus } from '../../src/git/status.ts'

const base = { code: 1, stdout: '', timedOut: false, message: 'git 失败了' }

describe('classifyError', () => {
  it('认证失败 → auth，并提示用凭据助手 / SSH（不弹交互输入）', () => {
    const err = classifyError({
      ...base,
      stderr: 'fatal: could not read Username for \'https://github.com\': terminal prompts disabled',
    })
    expect(err.kind).toBe('auth')
    // 保留 gh auth login 子串以兼容既有断言；但文案必须说清真正生效的路径：
    // 已配置的 Git 凭据助手（GCM / gh auth setup-git）会被使用，且不会弹交互输入。
    expect(err.message).toContain('gh auth login')
    expect(err.message).toContain('凭据助手')
    expect(err.message).toContain('GCM')
    expect(err.message).toContain('gh auth setup-git')
    expect(err.message).toContain('SSH')
    expect(err.message).toContain('不会弹交互式输入')
  })

  it('网络问题 → network', () => {
    const err = classifyError({
      ...base,
      stderr: "fatal: unable to access 'https://example.com/': Could not resolve host: example.com",
    })
    expect(err.kind).toBe('network')
  })

  it('锁文件残留 → locked，并告诉用户删哪个文件', () => {
    const err = classifyError({
      ...base,
      stderr: "fatal: Unable to create 'D:/repo/.git/index.lock': File exists.",
    })
    expect(err.kind).toBe('locked')
    expect(err.message).toContain('index.lock')
  })

  it('写不了 .git（如 FETCH_HEAD Permission denied）→ 提示检查只读/安全软件，并说明受限运行目录', () => {
    const err = classifyError({
      ...base,
      stderr: "error: cannot open '.git/FETCH_HEAD': Permission denied",
    })
    expect(err.message).toContain('Permission denied')
    expect(err.message).toContain('.git')
    expect(err.message).toContain('普通可写位置')
    expect(err.message).toContain('git fetch')
    // 原始 stderr 仍保留给排查/日志
    expect(err.raw).toContain('.git/FETCH_HEAD')
  })

  it('超时 → timeout', () => {
    const err = classifyError({ ...base, timedOut: true, stderr: '' })
    expect(err.kind).toBe('timeout')
  })

  it('认不出来时保留原始信息，不吞掉', () => {
    const err = classifyError({ ...base, stderr: 'fatal: something odd happened' })
    expect(err.kind).toBe('unknown')
    expect(err.message).toContain('something odd happened')
    expect(err.raw).toContain('something odd happened')
  })

  /*
    下面两条钉的是同一句话的两种含义。git 对「路径太长」和「目录没了」报的都是
    `cannot change to '<dir>': No such file or directory`，只看文案分不出来，
    判据只能是引号里那个路径有多长。判错方向的代价不对称：
    说成「路径太长」会让用户去挪目录（白折腾），说成「目录不在了」他才知道要重新指路。
  */
  it('目录被移走/删掉（路径不长）→ missing，并告诉他怎么重新指路', () => {
    const err = classifyError({
      ...base,
      code: 128,
      stderr: "fatal: cannot change to 'D:/Git/experiments/gone-repo': No such file or directory",
    })
    expect(err.kind).toBe('missing')
    expect(err.message).toContain('目录不在了')
    expect(err.message).toContain('编辑资料')
  })

  it('同一句话但路径长到 git 进不去 → path_too_long', () => {
    const long = `D:/${'x'.repeat(250)}`
    const err = classifyError({
      ...base,
      code: 128,
      stderr: `fatal: cannot change to '${long}': No such file or directory`,
    })
    expect(err.kind).toBe('path_too_long')
  })

  it('stderr 里 URL 内嵌的凭证会被抹掉（它会落进 repo_state.error）', () => {
    const err = classifyError({
      ...base,
      stderr:
        "fatal: unable to access 'https://someone:ghp_supersecrettoken@example.invalid/x.git/': The requested URL returned error: 401",
    })
    expect(err.raw).not.toContain('ghp_supersecrettoken')
    expect(err.message).not.toContain('ghp_supersecrettoken')
    expect(err.raw).toContain('https://***@example.invalid/x.git/')
    expect(err.kind).toBe('auth')
  })

  it('只有用户名的 URL（ssh / git@）原样保留——排查时要看得出访问的是谁', () => {
    const err = classifyError({
      ...base,
      stderr: "fatal: unable to access 'ssh://git@example.invalid/x.git/': Could not resolve host",
    })
    expect(err.raw).toContain('ssh://git@example.invalid/x.git/')
  })
})

describe('deriveStatus 优先级', () => {
  const base = {
    isRepo: true,
    dirty: false,
    detached: false,
    hasCommits: true,
    upstream: true,
    ahead: 0,
    behind: 0,
    upstreamGone: false,
    hasRemote: true,
  }

  it('脏工作区盖过「没有远程」', () => {
    expect(deriveStatus({ ...base, dirty: true, upstream: false, hasRemote: false })).toBe('dirty')
  })

  it('detached 盖过「没有上游」', () => {
    expect(deriveStatus({ ...base, detached: true, upstream: false })).toBe('detached')
  })

  it('有远程但没上游 vs 干脆没远程', () => {
    expect(deriveStatus({ ...base, upstream: false, hasRemote: true })).toBe('no_upstream')
    expect(deriveStatus({ ...base, upstream: false, hasRemote: false })).toBe('no_remote')
  })

  it('空仓库先于一切', () => {
    expect(deriveStatus({ ...base, hasCommits: false, dirty: true })).toBe('no_commits')
  })

  it('ahead / behind / diverged', () => {
    expect(deriveStatus({ ...base, ahead: 2 })).toBe('ahead')
    expect(deriveStatus({ ...base, behind: 3 })).toBe('behind')
    expect(deriveStatus({ ...base, ahead: 1, behind: 1 })).toBe('diverged')
    expect(deriveStatus(base)).toBe('up_to_date')
  })
})
