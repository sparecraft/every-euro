import { Page } from './Page'

export function NotFoundPage() {
  return (
    <Page title="Not found">
      <p>There is nothing at this address.</p>
      <p className="mt-4">
        <a className="font-semibold text-accent-ink underline-offset-4 hover:underline" href="/">
          Back to Every Euro
        </a>
      </p>
    </Page>
  )
}
