// The example link in Settings → Quick add.
import { describe, expect, test } from 'vitest'
import { exampleLink } from './QuickAddHelp'

describe('the example in Settings', () => {
  test('the budget, a coffee, spaces as %20', () => {
    expect(exampleLink('https://app.example', 'b-1'))
      .toBe('https://app.example/b/b-1/add?amount=4.50&payee=Coffee&category=Eating%20out')
    expect(exampleLink('http://localhost:5173', undefined)).toBe('http://localhost:5173/add?amount=4.50&payee=Coffee&category=Eating%20out')
  })
})
