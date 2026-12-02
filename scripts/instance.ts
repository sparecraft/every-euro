// instance.json and its copies (docs/self-host.md). The Edge Functions cannot read files outside
// supabase/functions, so they get a generated module; supabase/config.toml and wrangler.jsonc are
// read by their own tools and keep literal copies; the legal pages are generated from the app's
// name and contact address. All of them are compared here, and `--write` regenerates all of them.
//   node scripts/instance.ts --check        any copy that differs fails (CI, the deploy scripts)
//   node scripts/instance.ts --deployable   the same, and any template value left fails too
//   node scripts/instance.ts --write        regenerates every copy from instance.json
//   node scripts/instance.ts --get <key>    prints one value, for the shell scripts
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { placeholders, validateInstance, type Instance } from '../cloudflare/instance.ts'

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
export const FUNCTIONS_MODULE = 'supabase/functions/_shared/instance.ts'
export const CONFIG_TOML = 'supabase/config.toml'
export const WRANGLER = 'wrangler.jsonc'
export const PRIVACY = 'app/public/privacy.html'
export const TERMS = 'app/public/terms.html'

export function loadInstance(root = ROOT): Instance {
  return validateInstance(JSON.parse(readFileSync(join(root, 'instance.json'), 'utf8')))
}

/** supabase/functions/_shared/instance.ts for this instance. */
export function functionsModule(instance: Instance): string {
  const q = (s: string) => `'${s}'`
  return [
    '// Generated from instance.json by scripts/instance.ts (docs/self-host.md). Change',
    '// instance.json and run `node scripts/instance.ts --write`; never edit this file.',
    `export const APP_ORIGIN = ${q(instance.appOrigin)}`,
    `export const FORMER_ORIGINS: readonly string[] = [${instance.formerOrigins.map(q).join(', ')}]`,
    '',
  ].join('\n')
}

const escapeHtml = (s: string) =>
  s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;')

function contactLine(instance: Instance): string {
  const email = escapeHtml(instance.contactEmail)
  // The placeholder stays plain text, so the deploy scripts' CONTACT_EMAIL check finds it
  return instance.contactEmail.includes('@')
    ? `Questions about this instance: <a href="mailto:${email}">${email}</a>.`
    : `Questions about this instance: ${email}.`
}

function legalPage(instance: Instance, title: string, paragraphs: string[]): string {
  const name = escapeHtml(instance.appName)
  return [
    '<!doctype html>',
    '<!-- Generated from instance.json by scripts/instance.ts; never edit this file. -->',
    '<html lang="en">',
    '  <head>',
    '    <meta charset="UTF-8" />',
    '    <meta name="viewport" content="width=device-width, initial-scale=1" />',
    '    <meta name="robots" content="noindex, nofollow" />',
    `    <title>${title} · ${name}</title>`,
    '    <link rel="stylesheet" href="/legal.css" />',
    '  </head>',
    '  <body>',
    '    <main>',
    `      <h1>${title}</h1>`,
    ...paragraphs.map((p) => `      <p>\n        ${p}\n      </p>`),
    '      <p><a href="/">Back</a></p>',
    '    </main>',
    '  </body>',
    '</html>',
    '',
  ].join('\n')
}

/** app/public/privacy.html for this instance. */
export function privacyPage(instance: Instance): string {
  const name = escapeHtml(instance.appName)
  return legalPage(instance, 'Privacy', [
    `${name} is a self-hosted budgeting app, run privately by its operator for themselves and the
        members of their household. It is not offered to anyone else, and no one can sign up.`,
    `With the consent of the account holder, given at their bank, the app can read account and
        transaction information from the members' own bank accounts through Enable Banking. Each
        member connects only accounts they hold. Access is read-only: the app cannot make payments,
        and bank passwords are entered only at the bank.`,
    `The data is stored in the operator's own Supabase project and used only for the household's
        own budgeting. It is never sold, shared with third parties or used for advertising. Consent
        can be withdrawn at any time through the bank or Enable Banking, and it also ends by itself
        when it expires.`,
    contactLine(instance),
  ])
}

/** app/public/terms.html for this instance. */
export function termsPage(instance: Instance): string {
  const name = escapeHtml(instance.appName)
  return legalPage(instance, 'Terms', [
    `${name} is a personal, non-commercial tool for the members of one household and the bank
        accounts they each hold. It is not offered as a service to anyone else. It has read-only
        access to account information through Enable Banking, cannot make payments, and is
        provided as is, without warranty.`,
    contactLine(instance),
  ])
}

const SITE_URL = /^site_url = "([^"]*)"$/m
const WORKER_NAME = /^ {2}"name": "([^"]*)"/m

/** Every derived file and its content for this instance, given the current text of each. */
export function derivedFiles(instance: Instance, read: (path: string) => string): Record<string, string> {
  const config = read(CONFIG_TOML)
  const wrangler = read(WRANGLER)
  return {
    [FUNCTIONS_MODULE]: functionsModule(instance),
    [CONFIG_TOML]: config.replace(SITE_URL, `site_url = "${instance.appOrigin}"`),
    [WRANGLER]: wrangler.replace(WORKER_NAME, `  "name": "${instance.workerName}"`),
    [PRIVACY]: privacyPage(instance),
    [TERMS]: termsPage(instance),
  }
}

function reader(root: string) {
  return (path: string) => {
    try {
      return readFileSync(join(root, path), 'utf8')
    } catch {
      return ''
    }
  }
}

/** Each copy that disagrees with instance.json, as a sentence; empty when all agree. */
export function differences(instance: Instance, root = ROOT): string[] {
  const read = reader(root)
  const out: string[] = []
  if (read(FUNCTIONS_MODULE) !== functionsModule(instance)) {
    out.push(`${FUNCTIONS_MODULE} is out of date: run node scripts/instance.ts --write`)
  }
  const siteUrl = SITE_URL.exec(read(CONFIG_TOML))?.[1]
  if (siteUrl !== instance.appOrigin) {
    out.push(`${CONFIG_TOML} has site_url ${siteUrl ?? '(none)'}; instance.json has appOrigin ${instance.appOrigin}`)
  }
  const name = WORKER_NAME.exec(read(WRANGLER))?.[1]
  if (name !== instance.workerName) {
    out.push(`${WRANGLER} has name ${name ?? '(none)'}; instance.json has workerName ${instance.workerName}`)
  }
  if (read(PRIVACY) !== privacyPage(instance)) out.push(`${PRIVACY} is out of date: run node scripts/instance.ts --write`)
  if (read(TERMS) !== termsPage(instance)) out.push(`${TERMS} is out of date: run node scripts/instance.ts --write`)
  return out
}

/** Writes every derived file whose content changes; returns the paths written. */
export function writeDerived(instance: Instance, root = ROOT): string[] {
  const read = reader(root)
  if (!SITE_URL.test(read(CONFIG_TOML))) throw new Error(`${CONFIG_TOML} has no site_url line to update`)
  if (!WORKER_NAME.test(read(WRANGLER))) throw new Error(`${WRANGLER} has no "name" line to update`)
  const written: string[] = []
  for (const [path, content] of Object.entries(derivedFiles(instance, read))) {
    if (read(path) === content) continue
    writeFileSync(join(root, path), content)
    written.push(path)
  }
  return written
}

/** Problems that stop a deploy: drifted copies, then template values still in instance.json. */
export function deployProblems(instance: Instance, root = ROOT): string[] {
  const problems = differences(instance, root)
  for (const key of placeholders(instance)) {
    problems.push(`instance.json still has the template value for ${key}: run node scripts/setup.ts init (SETUP.md)`)
  }
  return problems
}

export function main(args: string[], root = ROOT, io = { out: process.stdout, err: process.stderr }): number {
  const [flag, key] = args
  let instance: Instance
  try {
    instance = loadInstance(root)
  } catch (e) {
    io.err.write(`${(e as Error).message}\n`)
    return 1
  }
  if (flag === '--write') {
    try {
      const written = writeDerived(instance, root)
      io.out.write(written.length > 0 ? written.map((p) => `wrote ${p}\n`).join('') : 'instance: every copy already up to date\n')
      return 0
    } catch (e) {
      io.err.write(`instance: ${(e as Error).message}\n`)
      return 1
    }
  }
  if (flag === '--get') {
    const value = key ? (instance as unknown as Record<string, unknown>)[key] : undefined
    if (typeof value !== 'string') {
      io.err.write(`no such value in instance.json: ${key ?? '(none given)'}\n`)
      return 1
    }
    io.out.write(`${value}\n`)
    return 0
  }
  if (flag === '--check' || flag === '--deployable') {
    const problems = flag === '--deployable' ? deployProblems(instance, root) : differences(instance, root)
    for (const p of problems) io.err.write(`instance: ${p}\n`)
    if (problems.length > 0) return 1
    io.out.write('instance: ok\n')
    return 0
  }
  io.err.write('usage: node scripts/instance.ts --check | --deployable | --write | --get <key>\n')
  return 2
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode = main(process.argv.slice(2))
