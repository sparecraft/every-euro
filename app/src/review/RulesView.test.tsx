// The rules page against a mocked client: the budget's rules in the order they are tried, with
// their payee, category, auto-approval, priority and hits; an edit through the table (priority,
// category, auto-approval) and apply_rules after it; delete_payee_alias after a second tap; a
// new rule through add_payee_alias.
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, test } from 'vitest'
import type { PayeeRule } from '../api/rules'
import { BUDGET, categories, groups } from '../test/fixtureA'
import { mockDb, type Responder } from '../test/mockDb'
import { renderWithDb } from '../test/render'
import { pick } from '../test/picker'
import { RulesView } from './RulesView'

const rule = (patch: Partial<PayeeRule>): PayeeRule => ({
  id: 'r1', pattern: 'VDP-TESCO STORES 3456', match_kind: 'exact', priority: 100, payee_id: 'p-tesco', category_id: 'groceries',
  auto_approve: false, hits: 4, created_by: 'user:w', created_at: '2026-10-20T10:00:00+00:00', ...patch,
})
const rules: PayeeRule[] = [
  rule({ id: 'r3', pattern: 'AMZN', match_kind: 'regex', payee_id: 'p-amazon', category_id: null, hits: 0, priority: 10 }),
  rule({ id: 'r2', pattern: 'NETFLIX', match_kind: 'prefix', payee_id: 'p-netflix', category_id: 'fun', auto_approve: true, hits: 1 }),
  rule({}),
]
const payees = [{ id: 'p-tesco', name: 'Tesco' }, { id: 'p-netflix', name: 'Netflix' }, { id: 'p-amazon', name: 'Amazon' }]

function setup(update: Responder = { data: [{ id: 'r1' }] }, list: PayeeRule[] = rules) {
  const m = mockDb(
    { apply_rules: { data: 2 }, delete_payee_alias: { data: 1 }, add_payee_alias: { data: 'r9' } },
    {
      payee_aliases: { data: list }, 'update:payee_aliases': update, payees: { data: payees },
      categories: { data: categories }, category_groups: { data: groups },
    },
  )
  renderWithDb(<RulesView budgetId={BUDGET} />, m)
  return { m, user: userEvent.setup() }
}

describe('RulesView', () => {
  test('rules in the order they are tried: exact, starts with, pattern; with payee, category, approval, priority, hits', async () => {
    const { m } = setup()
    const items = await screen.findAllByRole('button', { name: /^Rule / })
    expect(items.map((b) => b.getAttribute('aria-label'))).toEqual(['Rule VDP-TESCO STORES 3456', 'Rule NETFLIX', 'Rule AMZN'])
    expect(items[0]!.textContent).toBe('is exactlyVDP-TESCO STORES 3456→TescoGroceries · priority 100 · 4 hits')
    expect(items[1]!.textContent).toBe('starts withNETFLIX→NetflixFun · approves · priority 100 · 1 hit')
    expect(items[2]!.textContent).toBe('matches the patternAMZN→Amazonno category · priority 10 · 0 hits')
    expect(m.callsTo('payee_aliases')[0]!.args).toMatchObject({ budget_id: BUDGET })
  })

  test('an edit writes priority, category and auto-approval to the rule, then applies the rules', async () => {
    const { m, user } = setup()
    await user.click(await screen.findByRole('button', { name: 'Rule VDP-TESCO STORES 3456' }))
    const sheet = screen.getByRole('dialog', { name: 'Edit rule' })
    const priority = within(sheet).getByRole('textbox', { name: 'Priority' })
    await user.clear(priority)
    await user.type(priority, '5')
    await pick(user, within(sheet).getByRole('combobox', { name: 'Rule category' }), 'eating-out')
    await user.click(within(sheet).getByRole('checkbox', { name: 'Approve them automatically' }))
    await user.click(within(sheet).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(m.callsTo('apply_rules')).toHaveLength(1))
    expect(m.callsTo('payee_aliases', 'update')[0]!.args).toEqual({
      id: 'r1', values: { priority: 5, category_id: 'eating-out', auto_approve: true },
    })
    expect(m.callsTo('apply_rules')[0]!.args).toEqual({ p_budget: BUDGET })
    expect(await screen.findByText('Rule saved; 2 waiting rows changed.')).toBeTruthy()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBe(null))
  })

  test('no category means no auto-approval; a priority must be a whole number', async () => {
    const { m, user } = setup()
    await user.click(await screen.findByRole('button', { name: 'Rule NETFLIX' }))
    const sheet = screen.getByRole('dialog', { name: 'Edit rule' })
    await pick(user, within(sheet).getByRole('combobox', { name: 'Rule category' }), '')
    const auto = within(sheet).getByRole('checkbox', { name: 'Approve them automatically' }) as HTMLInputElement
    expect([auto.checked, auto.disabled]).toEqual([false, true])
    const priority = within(sheet).getByRole('textbox', { name: 'Priority' })
    await user.clear(priority)
    await user.type(priority, 'first')
    await user.click(within(sheet).getByRole('button', { name: 'Save' }))
    expect(within(sheet).getByRole('alert').textContent).toMatch(/whole number/)
    await user.clear(priority)
    await user.type(priority, '1')
    await user.click(within(sheet).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(m.callsTo('payee_aliases', 'update')).toHaveLength(1))
    expect(m.callsTo('payee_aliases', 'update')[0]!.args).toEqual({
      id: 'r2', values: { priority: 1, category_id: null, auto_approve: false },
    })
  })

  test('a rule that is gone (another phone deleted it) is reported, not saved silently', async () => {
    const { user } = setup({ data: [] })
    await user.click(await screen.findByRole('button', { name: 'Rule AMZN' }))
    await user.click(within(screen.getByRole('dialog', { name: 'Edit rule' })).getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('This rule is gone; the list is reloaded.')).toBeTruthy()
  })

  test('delete takes a second tap and goes through delete_payee_alias', async () => {
    const { m, user } = setup()
    await user.click(await screen.findByRole('button', { name: 'Rule AMZN' }))
    const sheet = screen.getByRole('dialog', { name: 'Edit rule' })
    await user.click(within(sheet).getByRole('button', { name: 'Delete rule' }))
    expect(m.callsTo('delete_payee_alias')).toHaveLength(0)
    await user.click(within(sheet).getByRole('button', { name: 'Tap again to delete the rule' }))
    await waitFor(() => expect(m.callsTo('delete_payee_alias')).toHaveLength(1))
    expect(m.callsTo('delete_payee_alias')[0]!.args).toEqual({ p_alias: 'r3' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBe(null))
  })

  test('a new "starts with" rule with a category that approves, then the rules run', async () => {
    const { m, user } = setup()
    await user.click(await screen.findByRole('button', { name: 'Add a rule' }))
    const sheet = screen.getByRole('dialog', { name: 'Add a rule' })
    expect((within(sheet).getByRole('combobox', { name: 'Match' }) as HTMLSelectElement).value).toBe('prefix')
    await user.click(within(sheet).getByRole('button', { name: 'Add rule' }))
    expect(within(sheet).getByRole('alert').textContent).toMatch(/payee text/)
    await user.type(within(sheet).getByRole('textbox', { name: 'Bank payee text' }), 'CENTRA')
    await user.type(within(sheet).getByRole('combobox', { name: 'Payee' }), 'Centra')
    await pick(user, within(sheet).getByRole('combobox', { name: 'Rule category' }), 'groceries')
    await user.click(within(sheet).getByRole('checkbox', { name: 'Approve them automatically' }))
    await user.click(within(sheet).getByRole('button', { name: 'Add rule' }))
    await waitFor(() => expect(m.callsTo('apply_rules')).toHaveLength(1))
    expect(m.callsTo('add_payee_alias')[0]!.args).toEqual({
      p_budget: BUDGET, p_pattern: 'CENTRA', p_kind: 'prefix', p_payee: 'Centra', p_category: 'groceries', p_auto_approve: true,
    })
    expect(await screen.findByText('Rule added; 2 waiting rows changed.')).toBeTruthy()
  })

  test('a rule that approves without a category (one Claude made) keeps approving when only its priority changes', async () => {
    const { m, user } = setup({ data: [{ id: 'r5' }] }, [rule({ id: 'r5', pattern: 'SALARY', category_id: null, auto_approve: true })])
    await user.click(await screen.findByRole('button', { name: 'Rule SALARY' }))
    const sheet = screen.getByRole('dialog', { name: 'Edit rule' })
    const auto = within(sheet).getByRole('checkbox', { name: 'Approve them automatically' }) as HTMLInputElement
    expect([auto.checked, auto.disabled]).toEqual([true, false])
    const priority = within(sheet).getByRole('textbox', { name: 'Priority' })
    await user.clear(priority)
    await user.type(priority, '7')
    await user.click(within(sheet).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(m.callsTo('payee_aliases', 'update')).toHaveLength(1))
    expect(m.callsTo('payee_aliases', 'update')[0]!.args).toEqual({
      id: 'r5', values: { priority: 7, category_id: null, auto_approve: true },
    })
  })
})
