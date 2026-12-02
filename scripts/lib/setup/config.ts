// setup.local.json: the household's instance, people and budgets (SETUP.md "Core setup").
// Gitignored: it holds the members' names and sign-in addresses. `setup.example.json` is the
// committed template. Validation returns every problem at once, as sentences.
import { validateInstance, type Instance } from '../../../cloudflare/instance.ts'

export interface SetupMember {
  slot: number
  displayName: string
  email: string
}

export interface SetupBudget {
  name: string
  currency: string
  memberSlots: number[]
  starterCategories: boolean
}

export interface SetupConfig {
  appName: string
  workerName: string
  /** Either the Cloudflare workers.dev subdomain or a full appOrigin (a custom domain). */
  workersSubdomain?: string
  appOrigin?: string
  contactEmail: string
  supabaseProjectRef: string
  supabasePublishableKey: string
  members: SetupMember[]
  budgets: SetupBudget[]
}

const KEYS = ['$comment', 'appName', 'workerName', 'workersSubdomain', 'appOrigin', 'contactEmail', 'supabaseProjectRef',
  'supabasePublishableKey', 'members', 'budgets']
const EMAIL = /^[^\s@<>"'&]+@[^\s@<>"'&]+\.[a-z]{2,}$/i
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const NAME = /^[\p{L}\p{N}][\p{L}\p{N} '’.&-]{0,39}$/u

/** The template values setup.example.json ships with; init refuses them. */
export const EXAMPLE_VALUES = {
  supabaseProjectRef: 'your-project-ref',
  supabasePublishableKey: 'sb_publishable_placeholder',
  workersSubdomain: 'choose-a-subdomain',
}

export function validateSetup(raw: unknown): { config: SetupConfig | null; problems: string[] } {
  const problems: string[] = []
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { config: null, problems: ['setup.local.json must hold an object (copy setup.example.json)'] }
  }
  const o = raw as Record<string, unknown>
  for (const k of Object.keys(o)) if (!KEYS.includes(k)) problems.push(`unknown key ${k}`)

  const str = (k: string) => (typeof o[k] === 'string' ? (o[k] as string).trim() : undefined)
  const appName = str('appName') ?? 'Every Euro'
  if (!NAME.test(appName)) problems.push('appName must be 1–40 letters, digits, spaces, apostrophes, dots or dashes')
  const workerName = str('workerName') ?? ''
  if (!DNS_LABEL.test(workerName)) problems.push('workerName must be lower-case letters, digits and dashes (e.g. every-euro)')
  const workersSubdomain = str('workersSubdomain')
  const appOrigin = str('appOrigin')
  if ((workersSubdomain === undefined) === (appOrigin === undefined)) {
    problems.push('give exactly one of workersSubdomain (your <name>.workers.dev subdomain) or appOrigin (a custom domain)')
  }
  if (workersSubdomain !== undefined && (!DNS_LABEL.test(workersSubdomain) || workersSubdomain === EXAMPLE_VALUES.workersSubdomain)) {
    problems.push('workersSubdomain must be your Cloudflare workers.dev subdomain (Workers & Pages → your subdomain)')
  }
  if (appOrigin !== undefined && !/^https:\/\/[a-z0-9.-]+$/.test(appOrigin)) {
    problems.push('appOrigin must be https://<host> with no path or trailing slash')
  }
  const contactEmail = str('contactEmail') ?? ''
  if (!EMAIL.test(contactEmail)) problems.push('contactEmail must be an email address (shown on the privacy and terms pages)')
  const supabaseProjectRef = str('supabaseProjectRef') ?? ''
  if (!/^[a-z0-9]{20}$/.test(supabaseProjectRef)) {
    problems.push('supabaseProjectRef must be the 20-character project ref (dashboard → Project Settings → General)')
  }
  const supabasePublishableKey = str('supabasePublishableKey') ?? ''
  if (!/^sb_publishable_[A-Za-z0-9_-]+$/.test(supabasePublishableKey) || supabasePublishableKey === EXAMPLE_VALUES.supabasePublishableKey) {
    problems.push('supabasePublishableKey must be the project\'s sb_publishable_ key (Project Settings → API Keys), never a secret key')
  }

  const members: SetupMember[] = []
  if (!Array.isArray(o.members) || o.members.length < 1 || o.members.length > 4) {
    problems.push('members must list one to four people')
  } else {
    o.members.forEach((m, i) => {
      const r = (m ?? {}) as Record<string, unknown>
      const slot = r.slot
      const displayName = typeof r.displayName === 'string' ? r.displayName.trim() : ''
      const email = typeof r.email === 'string' ? r.email.trim().toLowerCase() : ''
      if (!Number.isInteger(slot) || (slot as number) < 1 || (slot as number) > 4) problems.push(`members[${i}].slot must be 1, 2, 3 or 4`)
      if (!NAME.test(displayName)) problems.push(`members[${i}].displayName must be 1–40 letters, digits, spaces or simple punctuation`)
      if (!EMAIL.test(email)) problems.push(`members[${i}].email must be the address they will sign in with`)
      members.push({ slot: slot as number, displayName, email })
    })
    const dup = <T>(xs: T[]) => xs.filter((x, i) => xs.indexOf(x) !== i)
    for (const s of new Set(dup(members.map((m) => m.slot)))) problems.push(`slot ${s} is used twice`)
    for (const e of new Set(dup(members.map((m) => m.email)))) problems.push(`the email ${e} is used twice`)
  }

  const budgets: SetupBudget[] = []
  const slots = new Set(members.map((m) => m.slot))
  if (!Array.isArray(o.budgets) || o.budgets.length < 1) {
    problems.push('budgets must list at least one budget')
  } else {
    o.budgets.forEach((b, i) => {
      const r = (b ?? {}) as Record<string, unknown>
      const name = typeof r.name === 'string' ? r.name.trim() : ''
      const currency = typeof r.currency === 'string' ? r.currency.trim().toUpperCase() : ''
      const memberSlots = Array.isArray(r.memberSlots) ? r.memberSlots : []
      if (!NAME.test(name)) problems.push(`budgets[${i}].name must be 1–40 letters, digits, spaces or simple punctuation`)
      if (!/^[A-Z]{3}$/.test(currency)) problems.push(`budgets[${i}].currency must be a three-letter code such as EUR, GBP or USD`)
      if (memberSlots.length === 0 || !memberSlots.every((s) => Number.isInteger(s) && slots.has(s as number))
          || new Set(memberSlots).size !== memberSlots.length) {
        problems.push(`budgets[${i}].memberSlots must list the slots of members above, each once`)
      }
      if (r.starterCategories !== undefined && typeof r.starterCategories !== 'boolean') {
        problems.push(`budgets[${i}].starterCategories must be true or false`)
      }
      budgets.push({ name, currency, memberSlots: memberSlots as number[], starterCategories: r.starterCategories !== false })
    })
    const names = budgets.map((b) => b.name.toLowerCase())
    for (const n of new Set(names.filter((x, i) => names.indexOf(x) !== i))) problems.push(`two budgets are named ${n}`)
    for (const m of members) {
      if (Number.isInteger(m.slot) && !budgets.some((b) => b.memberSlots.includes(m.slot))) {
        problems.push(`${m.displayName || `slot ${m.slot}`} belongs to no budget`)
      }
    }
  }

  if (problems.length > 0) return { config: null, problems }
  return {
    config: { appName, workerName, workersSubdomain, appOrigin, contactEmail, supabaseProjectRef, supabasePublishableKey, members, budgets },
    problems,
  }
}

/** instance.json for this setup; formerOrigins come from the current instance.json. */
export function instanceFrom(config: SetupConfig, current?: Instance): Instance {
  const appOrigin = config.appOrigin ?? `https://${config.workerName}.${config.workersSubdomain}.workers.dev`
  return validateInstance({
    appName: config.appName,
    appOrigin,
    formerOrigins: (current?.formerOrigins ?? []).filter((o) => o !== appOrigin),
    supabaseUrl: `https://${config.supabaseProjectRef}.supabase.co`,
    supabasePublishableKey: config.supabasePublishableKey,
    workerName: config.workerName,
    contactEmail: config.contactEmail,
  })
}
