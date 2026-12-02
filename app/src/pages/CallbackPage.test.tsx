// The bank callback page (docs/bank-sync.md §3 step 2): the query leaves the address bar before
// anything reads it, code and state go to eb-callback exactly once (even under StrictMode's
// double effects), and the page ends with "return to the app"; a used or expired state is
// explained, and a bank error posts nothing.
import { screen } from '@testing-library/react'
import { StrictMode } from 'react'
import { afterEach, describe, expect, test } from 'vitest'
import { resetCallbackForTests, takeCallbackParams } from '../auth/callback-params'
import { mockDb, type Responder } from '../test/mockDb'
import { renderWithDb } from '../test/render'
import { CallbackPage } from './CallbackPage'

const STATE = 'S'.repeat(43)
afterEach(() => {
  resetCallbackForTests()
  window.history.replaceState(null, '', '/')
})

function arrive(query: string, callback: Responder) {
  window.history.replaceState(null, '', `/auth/callback${query}`)
  takeCallbackParams()
  const m = mockDb({}, {}, { 'eb-callback': callback })
  renderWithDb(<StrictMode><CallbackPage /></StrictMode>, m)
  return m
}

describe('CallbackPage', () => {
  test('strips the query, posts code and state once, then says to return to the app', async () => {
    const m = arrive(`?code=mock-code&state=${STATE}`, { data: { run_id: 'r1', accounts: 2 } })
    expect(window.location.pathname).toBe('/auth/callback')
    expect(window.location.search).toBe('')
    expect(await screen.findByText(/Your bank is connected with 2 accounts/)).toBeTruthy()
    expect(screen.getByText('You can close this tab and return to the app.')).toBeTruthy()
    expect(m.callsTo('eb-callback', 'invoke').map((c) => c.args)).toEqual([{ code: 'mock-code', state: STATE }])
  })

  test('a used or expired state is explained', async () => {
    arrive(`?code=mock-code&state=${STATE}`, {
      error: { message: 'Edge Function returned a non-2xx status code', context: new Response(JSON.stringify({ error: 'state_invalid' }), { status: 400 }) },
    })
    expect(await screen.findByRole('alert')).toHaveProperty('textContent',
      'This link was already used or has expired. Start again from Bank connections in the app.')
  })

  test('the bank\'s error, or no code at all, posts nothing', async () => {
    const m = arrive('?error=access_denied&state=x', { data: {} })
    expect(screen.getByText('The bank did not complete the connection.')).toBeTruthy()
    expect(m.callsTo('eb-callback', 'invoke')).toEqual([])
    resetCallbackForTests()
  })
})

describe('CallbackPage after a renewal (M3c)', () => {
  test('says the access is renewed and the links kept, and names a history gap', async () => {
    arrive(`?code=mock-code&state=${STATE}`, {
      data: { run_id: 'r2', accounts: 3, renewed: true, history_gap: { from: '2026-07-01', to: '2026-07-24' } },
    })
    expect(await screen.findByText(/Your bank access is renewed for 3 accounts\. Every linked account stays linked/)).toBeTruthy()
    expect(screen.getByText(/no longer gives the rows from 1 Jul 2026 to 24 Jul 2026: import that period from the bank’s CSV export/))
      .toBeTruthy()
    expect(screen.queryByText(/Your bank is connected/)).toBe(null)
  })
})
