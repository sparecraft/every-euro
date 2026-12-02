// What the payee field lists (payeeModel.ts): "Transfer to/from" each other open account, the
// saved payees that match, prefix matches first, at most PAYEE_LIMIT of them.
import { describe, expect, test } from 'vitest'
import type { AccountBalance, Payee } from '../api/types'
import { PAYEE_LIMIT, payeeOptions, transferLabel } from './payeeModel'

const account = (id: string, name: string, patch: Partial<AccountBalance> = {}): AccountBalance => ({
  account_id: id, account_name: name, on_budget: true, currency: 'EUR', closed: false, balance_native: 0, balance_budget: 0,
  cleared_balance: 0, working_balance: 0, ...patch,
})
const accounts = [account('current', 'Current'), account('savings', 'Savings'), account('pension', 'Pension', { on_budget: false }),
  account('old', 'Old Card', { closed: true })]
const payees: Payee[] = [{ id: 'p1', name: 'Tesco' }, { id: 'p2', name: 'Café Nero' }, { id: 'p3', name: 'Lidl Tesco Express' }]
const names = (l: ReturnType<typeof payeeOptions>) => ({
  transfers: l.transfers.map((o) => (o.kind === 'transfer' ? o.label : '')),
  payees: l.payees.map((o) => (o.kind === 'payee' ? o.name : '')),
})

describe('payeeOptions', () => {
  test('a transfer to every other open account, tracking ones marked; the row\'s own and closed accounts left out', () => {
    const l = payeeOptions({ accounts, payees, ownAccountId: 'current', outflow: true, query: '' })
    expect(names(l).transfers).toEqual(['Transfer to Savings', 'Transfer to Pension'])
    expect(l.transfers.map((o) => o.kind === 'transfer' && o.tracking)).toEqual([false, true])
    expect(names(l).payees).toEqual(['Café Nero', 'Lidl Tesco Express', 'Tesco'])
    expect(names(payeeOptions({ accounts, payees, ownAccountId: 'savings', outflow: false, query: '' })).transfers)
      .toEqual(['Transfer from Current', 'Transfer from Pension'])
  })

  test('typing filters both, accents and case aside; "transfer" finds the transfers; prefix matches come first', () => {
    expect(names(payeeOptions({ accounts, payees, ownAccountId: 'current', outflow: true, query: 'tesco' })))
      .toEqual({ transfers: [], payees: ['Tesco', 'Lidl Tesco Express'] })
    expect(names(payeeOptions({ accounts, payees, ownAccountId: 'current', outflow: true, query: 'cafe' })).payees).toEqual(['Café Nero'])
    expect(names(payeeOptions({ accounts, payees, ownAccountId: 'current', outflow: true, query: 'transf sav' })))
      .toEqual({ transfers: ['Transfer to Savings'], payees: [] })
    expect(names(payeeOptions({ accounts, payees, ownAccountId: 'current', outflow: true, query: 'payment' })).transfers).toHaveLength(2)
  })

  test('at most PAYEE_LIMIT payees, the rest counted', () => {
    const many = Array.from({ length: PAYEE_LIMIT + 5 }, (_, i) => ({ id: `p${i}`, name: `Payee ${String(i).padStart(3, '0')}` }))
    const l = payeeOptions({ accounts, payees: many, ownAccountId: 'current', outflow: true, query: '' })
    expect(l.payees).toHaveLength(PAYEE_LIMIT)
    expect(l.more).toBe(5)
  })

  test('transferLabel', () => {
    expect(transferLabel(true, 'Savings')).toBe('Transfer to Savings')
    expect(transferLabel(false, 'Savings')).toBe('Transfer from Savings')
  })
})
