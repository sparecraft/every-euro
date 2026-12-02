// Typed wrappers for the Enable Banking endpoints M3a uses (research.md §1–§2; the OpenAPI spec
// at enablebanking.com/docs/api/reference): POST /auth, POST /sessions, GET /aspsps, GET
// /accounts/{uid}/balances and GET /accounts/{uid}/transactions, and since M3c DELETE
// /sessions/{session_id} (disconnecting: the session and its consent end). Every request goes through the
// injected fetch (tests replay recorded synthetic responses) with a fresh JWT from the provider.
// PSU headers (the user's own IP address and user agent) go on a data request only when the
// caller passes them: a user-present fetch must carry them, a background one never does.
//
// Errors become EbError with the API's error code when it gives one (`error` in the body, e.g.
// EXPIRED_SESSION, ASPSP_RATE_LIMIT_EXCEEDED) and a kind that decides what the run does
// (bank-sync.md §8): rate_limit → the run is partial, session → the connection needs
// re-consent, bank → partial (the next slot retries), other → the run fails.
import { CodedError, type Fetch } from './http.ts'

export const EB_API = 'https://api.enablebanking.com'
const TIMEOUT_MS = 30_000

export interface Amount {
  currency: string
  amount: string
}
export interface Aspsp {
  name: string
  country: string
  /** seconds */
  maximum_consent_validity?: number
  psu_types?: string[]
  [k: string]: unknown
}
export interface AuthRequest {
  access: { valid_until: string }
  aspsp: { name: string; country: string }
  state: string
  redirect_url: string
  psu_type: 'personal' | 'business'
}
export interface AuthResponse {
  url: string
  authorization_id?: string
}
export interface AccountIdentification {
  iban?: string | null
  other?: { identification?: string; scheme_name?: string } | null
}
export interface SessionAccount {
  uid: string
  identification_hash: string
  account_id?: AccountIdentification | null
  name?: string | null
  details?: string | null
  product?: string | null
  currency?: string | null
  cash_account_type?: string | null
  usage?: string | null
  [k: string]: unknown
}
export interface SessionResponse {
  session_id: string
  accounts: SessionAccount[]
  aspsp?: { name: string; country: string }
  psu_type?: string
  access?: { valid_until?: string }
}
export interface Balance {
  name?: string | null
  balance_amount: Amount
  balance_type: string
  reference_date?: string | null
  last_change_date_time?: string | null
}
export interface Party {
  name?: string | null
}
export interface Transaction {
  entry_reference?: string | null
  transaction_id?: string | null
  transaction_amount: Amount
  credit_debit_indicator?: 'CRDT' | 'DBIT' | string | null
  status: string
  booking_date?: string | null
  value_date?: string | null
  transaction_date?: string | null
  creditor?: Party | null
  debtor?: Party | null
  /** the accounts of the two sides; the counterparty's becomes a hash (eb-rows.ts), never stored */
  creditor_account?: AccountIdentification | null
  debtor_account?: AccountIdentification | null
  remittance_information?: string[] | null
  note?: string | null
  exchange_rate?: { instructed_amount?: Amount | null; unit_currency?: string | null; exchange_rate?: string | null } | null
  /** the card merchant's category code (ISO 18245), when the bank sends one */
  merchant_category_code?: string | null
  [k: string]: unknown
}
export interface TransactionsPage {
  transactions: Transaction[]
  continuation_key?: string | null
}
export interface TransactionsQuery {
  date_from?: string
  date_to?: string
  continuation_key?: string | null
  strategy?: 'default' | 'longest'
  transaction_status?: 'BOOK' | 'PDNG'
}
/** The user's own IP address and user agent, for a user-present fetch (research.md §2). */
export interface Psu {
  ip: string | null
  user_agent: string | null
}

export type EbErrorKind = 'rate_limit' | 'session' | 'bank' | 'other'

const SESSION_CODES = new Set(['EXPIRED_SESSION', 'CLOSED_SESSION', 'REVOKED_SESSION', 'SESSION_DOES_NOT_EXIST', 'INVALID_SESSION'])
const BANK_CODES = new Set(['ASPSP_ERROR', 'ASPSP_TIMEOUT', 'ASPSP_UNAVAILABLE'])

export class EbError extends CodedError {
  constructor(code: string, readonly httpStatus: number, readonly kind: EbErrorKind) {
    super(code, 502)
    this.name = 'EbError'
  }
}

export function ebErrorOf(status: number, body: unknown): EbError {
  const named = body !== null && typeof body === 'object' ? (body as { error?: unknown }).error : undefined
  const code = typeof named === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(named) ? named : `eb_http_${status}`
  const kind: EbErrorKind = status === 429 || code === 'ASPSP_RATE_LIMIT_EXCEEDED' ? 'rate_limit'
    : SESSION_CODES.has(code) ? 'session'
    : BANK_CODES.has(code) || status >= 500 ? 'bank'
    : 'other'
  return new EbError(code, status, kind)
}

export function psuHeaders(psu: Psu | null | undefined): Record<string, string> {
  if (!psu) return {}
  const headers: Record<string, string> = {}
  if (psu.ip) headers['psu-ip-address'] = psu.ip
  if (psu.user_agent) headers['psu-user-agent'] = psu.user_agent
  return headers
}

export interface EbClientOptions {
  fetch: Fetch
  jwt: () => Promise<string>
  baseUrl?: string
}

export function ebClient({ fetch: fetchFn, jwt, baseUrl = EB_API }: EbClientOptions) {
  async function call<T>(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown, extra: Record<string, string> = {}): Promise<T> {
    const headers: Record<string, string> = { authorization: `Bearer ${await jwt()}`, accept: 'application/json', ...extra }
    if (body !== undefined) headers['content-type'] = 'application/json'
    let res: Response
    try {
      res = await fetchFn(`${baseUrl}${path}`, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS),
      })
    } catch {
      throw new EbError('eb_unreachable', 0, 'bank')
    }
    const text = await res.text()
    let parsed: unknown = null
    try {
      parsed = text ? JSON.parse(text) : null
    } catch {
      parsed = null
    }
    if (!res.ok) throw ebErrorOf(res.status, parsed)
    if (method === 'DELETE') return (parsed ?? {}) as T  // any 2xx: the session is gone
    if (parsed === null || typeof parsed !== 'object') throw new EbError('eb_response_invalid', res.status, 'other')
    return parsed as T
  }
  const uidPath = (uid: string) => {
    if (!/^[A-Za-z0-9-]{1,100}$/.test(uid)) throw new EbError('eb_account_uid_invalid', 0, 'other')
    return `/accounts/${uid}`
  }
  return {
    startAuth: (request: AuthRequest) => call<AuthResponse>('POST', '/auth', request),
    createSession: (code: string) => call<SessionResponse>('POST', '/sessions', { code }),
    /** Ends a session and the bank consent behind it. A session the bank already ended answers with
     * a session error code (EbError kind 'session') or 404, which the caller may count as closed. */
    async deleteSession(sessionId: string): Promise<void> {
      if (!/^[A-Za-z0-9-]{1,100}$/.test(sessionId)) throw new EbError('eb_session_id_invalid', 0, 'other')
      await call<unknown>('DELETE', `/sessions/${sessionId}`)
    },
    async aspsps(country: string, psuType = 'personal'): Promise<Aspsp[]> {
      const q = new URLSearchParams({ country, psu_type: psuType })
      return (await call<{ aspsps?: Aspsp[] }>('GET', `/aspsps?${q}`)).aspsps ?? []
    },
    async balances(uid: string, psu?: Psu | null): Promise<Balance[]> {
      return (await call<{ balances?: Balance[] }>('GET', `${uidPath(uid)}/balances`, undefined, psuHeaders(psu))).balances ?? []
    },
    async transactions(uid: string, query: TransactionsQuery, psu?: Psu | null): Promise<TransactionsPage> {
      const q = new URLSearchParams()
      for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== '') q.set(k, String(v))
      const s = q.toString()
      const page = await call<TransactionsPage>('GET', `${uidPath(uid)}/transactions${s ? `?${s}` : ''}`, undefined, psuHeaders(psu))
      return { transactions: Array.isArray(page.transactions) ? page.transactions : [], continuation_key: page.continuation_key ?? null }
    },
  }
}
export type EbClient = ReturnType<typeof ebClient>

/** The ASPSP's maximum consent in seconds, from one GET /aspsps per run (cached by the caller). */
/** A name with case, spaces and punctuation taken out, for comparing how a bank is written. */
const fold = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '')

/**
 * How the app's preset names (app/src/connections/banks.ts) may be written in Enable Banking's
 * list, which is matched by exact name in POST /auth. Keyed by the folded preset; the pattern runs
 * on the folded list entry. 2026-10-24: "PTSB" was not found for IE; Enable Banking writes the
 * bank out in full.
 */
const ALIASES: Record<string, RegExp> = {
  ptsb: /^(permanenttsb|ptsb|permanenttsbplc|tsb)/,
  permanenttsb: /^(permanenttsb|ptsb|tsb)/,
  aib: /^(aib|alliedirish)/,
  alliedirishbanks: /^(aib|alliedirish)/,
  bankofireland: /^(bankofireland|boi)/,
  boi: /^(bankofireland|boi)/,
  revolut: /^revolut/,
}

/**
 * The list entry for a bank: by exact name and country first, then by the folded name, then by
 * the aliases above; a personal-banking entry wins when several match. Null when the country's
 * list has nothing like it (eb-auth-start answers aspsp_unknown).
 */
export function resolveAspsp(aspsps: Aspsp[], name: string, country: string): Aspsp | null {
  const here = aspsps.filter((a) => a.country === country)
  const exact = here.find((a) => a.name === name)
  if (exact) return exact
  const wanted = fold(name)
  const personalFirst = (list: Aspsp[]) =>
    list.find((a) => !Array.isArray(a.psu_types) || a.psu_types.includes('personal')) ?? list[0] ?? null
  const folded = here.filter((a) => fold(a.name) === wanted)
  if (folded.length) return personalFirst(folded)
  const alias = ALIASES[wanted]
  if (!alias) return null
  return personalFirst(here.filter((a) => alias.test(fold(a.name))))
}

/** The entry's consent validity in whole seconds, or null when it has none. */
export function consentSeconds(aspsp: Aspsp | null): number | null {
  const s = aspsp?.maximum_consent_validity
  return typeof s === 'number' && Number.isFinite(s) && s > 0 ? Math.floor(s) : null
}

export function maximumConsent(aspsps: Aspsp[], name: string, country: string): number | null {
  return consentSeconds(resolveAspsp(aspsps, name, country))
}
