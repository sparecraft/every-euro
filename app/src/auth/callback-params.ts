// The bank sends the browser back to /auth/callback?code=…&state=… (bank-sync.md §3, step 2).
// On iOS that opens in Safari, not the installed app, so the page works without a session.
// The query leaves the address bar and the history entry before the router or anything else
// reads the URL; the values stay in memory only, and the page posts them to eb-callback once
// (finishOnce: React's development double effects and re-renders never post a second time,
// which the single-use state would refuse anyway).

export const CALLBACK_PATH = '/auth/callback'

export interface CallbackParams {
  code: string | null
  state: string | null
  error: string | null
}

let received: CallbackParams | null = null

/** Call once, before the router is created. */
export function takeCallbackParams(): void {
  const { pathname, search } = window.location
  if (pathname !== CALLBACK_PATH || search === '') return
  const query = new URLSearchParams(search)
  received = { code: query.get('code'), state: query.get('state'), error: query.get('error') }
  window.history.replaceState(null, '', pathname)
}

export function callbackParams(): CallbackParams | null {
  return received
}

let finishing: Promise<unknown> | null = null

/** Runs `post` the first time only; later calls get the same promise. */
export function finishOnce<T>(post: () => Promise<T>): Promise<T> {
  finishing ??= post()
  return finishing as Promise<T>
}

/** Tests only: forget what was received and posted. */
export function resetCallbackForTests(): void {
  received = null
  finishing = null
}
