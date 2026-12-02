import { afterEach, expect, test, vi } from 'vitest'
import { log } from '../supabase/functions/_shared/log.ts'

afterEach(() => vi.restoreAllMocks())

test('the Edge Function logger passes only its allowlisted fields', () => {
  const out = vi.spyOn(console, 'log').mockImplementation(() => {})
  const entry = {
    fn: 'eb-sync',
    run_id: 'r1',
    count: 3,
    error_code: null,
    code: 'authorisation-code',
    session_id: 'session',
    payload: { iban: 'IE00TEST' },
  }
  log(entry)
  expect(out).toHaveBeenCalledOnce()
  expect(JSON.parse(out.mock.calls[0]![0] as string)).toEqual({ fn: 'eb-sync', run_id: 'r1', count: 3, error_code: null })
})

test('non-scalar values in allowed fields are dropped and long text is cut', () => {
  const out = vi.spyOn(console, 'log').mockImplementation(() => {})
  log({ status: { body: 'raw' } as unknown as string, error_code: 'x'.repeat(500) })
  expect(JSON.parse(out.mock.calls[0]![0] as string)).toEqual({ error_code: 'x'.repeat(120) })
})
