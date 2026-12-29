import { describe, expect, it } from 'vitest'
import { formatMessageTime } from './format'

describe('formatMessageTime', () => {
  const now = new Date(2026, 11, 29, 20, 0, 0)

  it('今天只显示 HH:mm', () => {
    expect(formatMessageTime(new Date(2026, 11, 29, 18, 5).toISOString(), now)).toBe('18:05')
  })

  it('同年显示 MM-DD HH:mm，跨年显示 YYYY-MM-DD HH:mm', () => {
    expect(formatMessageTime(new Date(2026, 11, 28, 9, 7).toISOString(), now)).toBe('12-28 09:07')
    expect(formatMessageTime(new Date(2025, 0, 2, 3, 4).toISOString(), now)).toBe(
      '2025-01-02 03:04',
    )
  })

  it('非法时间返回空串', () => {
    expect(formatMessageTime('', now)).toBe('')
    expect(formatMessageTime('not-a-date', now)).toBe('')
  })
})
