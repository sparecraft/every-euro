import { describe, expect, test } from 'vitest'
import { DbError, isConflict, messageOf } from './errors'

describe('errors', () => {
  test('a stale version, a deadlock and a serialisation failure all mean "reload and try again"', () => {
    for (const code of ['EE409', '40P01', '40001']) {
      const e = new DbError({ code, message: 'deadlock detected' })
      expect({ code, conflict: isConflict(e), message: messageOf(e) }).toEqual({
        code, conflict: true, message: 'This changed on the other phone a moment ago. It has been reloaded; try again.',
      })
    }
  })

  test('any other error shows the database\'s own sentence', () => {
    const e = new DbError({ code: '23514', message: 'account Savings is closed; its balance cannot change' })
    expect(isConflict(e)).toBe(false)
    expect(messageOf(e)).toBe('Account Savings is closed; its balance cannot change')
    expect(isConflict(null)).toBe(false)
  })
})
