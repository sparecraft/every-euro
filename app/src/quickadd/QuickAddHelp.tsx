// Settings → Quick add: what a quick-add link is, an example for the budget open here to copy, the
// fields it takes, and two recipes: an iPhone Shortcut that asks for the amount each time, and a
// bookmark. The link opens in Safari (not in the installed app), and Safari keeps a sign-in of its
// own, which is said.
import { Link } from '@tanstack/react-router'
import { useState } from 'react'
import { LinkIcon } from '../components/icons'
import { Button, Card, SectionLabel, useNotice } from '../components/ui'
import { CopyIcon } from '../export/icons'

const EXAMPLE = { amount: '4.50', payee: 'Coffee', category: 'Eating out' }

/** The example link for a budget: a coffee, the amount to change. Spaces as %20, which every app keeps. */
export function exampleLink(origin: string, budgetId: string | undefined): string {
  const path = budgetId ? `/b/${encodeURIComponent(budgetId)}/add` : '/add'
  const query = Object.entries(EXAMPLE).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')
  return `${origin}${path}?${query}`
}

const FIELDS: [name: string, what: string][] = [
  ['amount', '4.50 is money out; add inflow=1 for money in'],
  ['payee', 'as you would type it'],
  ['category', 'its name, in any case; none found: Uncategorised'],
  ['account', 'its name; none found: the account you last added to'],
  ['memo', 'any text'],
  ['date', 'YYYY-MM-DD; today when left out'],
]

export function QuickAddHelp({ budgetId, budgetName }: { budgetId: string | undefined; budgetName: string | undefined }) {
  const { notify } = useNotice()
  const [copied, setCopied] = useState(false)
  const link = exampleLink(typeof window === 'undefined' ? '' : window.location.origin, budgetId)
  async function copy() {
    try {
      await navigator.clipboard.writeText(link)
      setCopied(true)
      notify('Link copied.', 'success')
    } catch {
      notify('This browser did not allow copying. Select the link and copy it instead.', 'error')
    }
  }
  return (
    <section className="mb-6" aria-labelledby="quick-add-title">
      <SectionLabel id="quick-add-title">Quick add</SectionLabel>
      <Card className="p-4">
        <p className="text-body text-ink">
          A link that opens Add transaction already filled in, to check and add. Keep it as a Shortcut or a bookmark and a
          coffee is two taps.
        </p>
        <div className="mt-4 rounded-control bg-sunken p-3">
          <p className="mb-1.5 flex items-center gap-1.5 text-caption font-semibold tracking-wide text-ink-2 uppercase">
            <LinkIcon size={14} />Example{budgetName ? ` for ${budgetName}` : ''}
          </p>
          <p className="font-mono text-footnote leading-5 text-ink select-all [overflow-wrap:anywhere]" data-testid="quick-add-link">{link}</p>
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button size="sm" icon={<CopyIcon size={16} />} onClick={() => void copy()}>{copied ? 'Copied' : 'Copy link'}</Button>
          <Link to={budgetId ? '/b/$budgetId/add' : '/add'} params={budgetId ? { budgetId } : {}} search={EXAMPLE}
                className="hit inline-flex min-h-9 items-center rounded-control px-3 text-footnote font-semibold text-accent-ink hover:bg-accent-soft">
            Try it
          </Link>
        </div>
        <dl className="mt-4 divide-y divide-line border-y border-line">
          {FIELDS.map(([name, what]) => (
            <div key={name} className="flex gap-3 py-2 text-footnote">
              <dt className="w-18 shrink-0 font-mono text-ink">{name}</dt>
              <dd className="min-w-0 text-ink-2">{what}</dd>
            </div>
          ))}
        </dl>
        <p className="mt-2 text-caption text-ink-2">
          Every part is optional. <span className="font-mono">/add</span> without a budget uses the one last opened on that device.
        </p>
        <h3 className="mt-5 text-body font-semibold text-ink">An iPhone Shortcut</h3>
        <p className="mt-1 text-footnote text-ink-2">
          In Shortcuts, make a new shortcut with two actions: Ask for Input (input type Number, prompt “Amount”), then Open URLs
          with the link above, its 4.50 replaced by the Provided Input variable. Name it “Coffee”, and from its Share menu add it
          to the Home Screen, or say “Coffee” to Siri. It opens in Safari, which has a sign-in of its own: sign in there once.
        </p>
        <h3 className="mt-4 text-body font-semibold text-ink">A bookmark</h3>
        <p className="mt-1 text-footnote text-ink-2">
          On a computer, bookmark the link with the payee and category you use most, without the amount; the form waits for it.
          On the iPhone, Add to Home Screen in Safari opens Every Euro at its start page rather than the link, so put the
          Shortcut on the Home Screen instead.
        </p>
      </Card>
    </section>
  )
}
