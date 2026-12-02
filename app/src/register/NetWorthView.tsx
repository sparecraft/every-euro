// Today's balances, account by account (v_net_worth, budget-rules.md §12): every open account in
// its own currency and in the budget's at the rate of each row's day; a foreign account also shows
// its value at the latest ECB rate and the unrealised difference. Information only: none of it is
// in the budget. Since 2026-10-23 this is the lower half of Reports → Net worth
// (reports/NetWorthReport), under the month-by-month history; /b/<budget>/net-worth opens it there.
import type { ReactElement } from 'react'
import { formatRate, type NetWorthRow } from '../api/accounts'
import { BankIcon, CashIcon, ChartIcon, HomeIcon, SavingsIcon, WalletIcon, type IconProps } from '../components/icons'
import { Money, SectionLabel } from '../components/ui'
import { dayLabel } from '../lib/dates'

const KIND_ICONS: Record<string, (p: IconProps) => ReactElement> = {
  checking: BankIcon, savings: SavingsIcon, cash: CashIcon, investment: ChartIcon, loan: HomeIcon,
}

/** Every open account's balance today, cash accounts then tracking ones; a row opens its register. */
export function NetWorthAccounts({ list, currency, onOpen, wide = false }: {
  list: NetWorthRow[]; currency: string; onOpen?: (accountId: string) => void; wide?: boolean
}) {
  const section = (title: string, items: NetWorthRow[]) => items.length === 0 ? null : (
    <section>
      <SectionLabel trailing={<Money cents={items.reduce((s, r) => s + r.balance_budget, 0)} currency={currency} kind="balance" className="pr-3 font-semibold" />}>
        {title}
      </SectionLabel>
      <ul className="divide-y divide-line overflow-hidden rounded-card bg-surface shadow-card">
        {items.map((r) => {
          const Icon = KIND_ICONS[r.kind] ?? WalletIcon
          return (
            <li key={r.account_id} className="px-4 py-3" data-testid={`nw-${r.account_id}`}>
              <button type="button" className="hit flex w-full items-center gap-3 text-left disabled:cursor-default" disabled={!onOpen}
                      onClick={() => onOpen?.(r.account_id)}>
                <span className="grid size-9 shrink-0 place-items-center rounded-full bg-sunken text-ink-2"><Icon size={18} /></span>
                <span className="min-w-0 flex-1 truncate text-body font-medium">{r.account_name}</span>
                <Money cents={r.balance_budget} currency={currency} kind="balance" className="text-body font-semibold" />
              </button>
              {r.currency !== currency ? (
                <div className="mt-2 space-y-0.5 rounded-control bg-sunken px-3 py-2 text-caption text-ink-2 sm:ml-12">
                  <p className="flex justify-between gap-2">
                    <span>Balance in {r.currency}</span>
                    <Money cents={r.balance_native} currency={r.currency} />
                  </p>
                  {r.rate_micro !== null && r.indicative !== null ? (
                    <>
                      <p className="flex justify-between gap-2">
                        <span>At 1 {currency} = {formatRate(r.rate_micro)} {r.currency} ({r.rate_date ? dayLabel(r.rate_date) : 'latest'})</span>
                        <Money cents={r.indicative} currency={currency} className="shrink-0" />
                      </p>
                      <p className="flex justify-between gap-2">
                        <span>Unrealised</span>
                        <Money cents={r.unrealised ?? 0} currency={currency} kind="signed" />
                      </p>
                    </>
                  ) : <p>No ECB rate for {r.currency} yet.</p>}
                </div>
              ) : null}
            </li>
          )
        })}
      </ul>
    </section>
  )
  return (
    <div className={wide ? 'grid items-start gap-6 lg:grid-cols-2' : 'space-y-5'}>
      {section('Cash accounts', list.filter((r) => r.on_budget))}
      {section('Tracking accounts', list.filter((r) => !r.on_budget))}
    </div>
  )
}

/** Today's total, at the rates of each row's day; with foreign accounts also at the latest ECB rates. */
export function netWorthToday(list: NetWorthRow[]) {
  return {
    total: list.reduce((s, r) => s + r.balance_budget, 0),
    assets: list.reduce((s, r) => s + Math.max(0, r.balance_budget), 0),
    debts: list.reduce((s, r) => s + Math.min(0, r.balance_budget), 0),
    // an account without a rate counts at its historical value
    atLatest: list.reduce((s, r) => s + (r.indicative ?? r.balance_budget), 0),
    unrealised: list.reduce((s, r) => s + (r.unrealised ?? 0), 0),
  }
}

/** What the foreign-currency accounts are worth at the latest ECB rates; nothing without any. */
export function CurrencyNote({ list, currency }: { list: NetWorthRow[]; currency: string }) {
  const foreign = list.filter((r) => r.currency !== currency)
  if (foreign.length === 0) return null
  const noRate = foreign.filter((r) => r.rate_micro === null)
  const { atLatest, unrealised } = netWorthToday(list)
  return (
    <div className="space-y-2">
      <dl className="divide-y divide-line rounded-control bg-sunken px-3 text-footnote">
        <div className="flex justify-between gap-2 py-2" data-testid="nw-latest">
          <dt className="text-ink-2">At the latest ECB rates</dt>
          <dd><Money cents={atLatest} currency={currency} className="font-semibold" /></dd>
        </div>
        <div className="flex justify-between gap-2 py-2" data-testid="nw-unrealised">
          <dt className="text-ink-2">Unrealised currency difference</dt>
          <dd><Money cents={unrealised} currency={currency} kind="signed" className="font-semibold" /></dd>
        </div>
      </dl>
      <p className="text-caption text-ink-2">
        Each row counts at the rate of its own day; the latest-rate figure is for information and changes nothing in the budget.
        {noRate.length > 0 ? ` ${noRate.map((r) => r.account_name).join(', ')} count at their historical value until a rate arrives.` : ''}
      </p>
    </div>
  )
}
