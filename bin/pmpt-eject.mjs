#!/usr/bin/env node
/**
 * pmpt-eject — manage, sign, verify, compile, and shadow-check rescued OpenAI
 * prompt stores locally or over HTTPS after v1/prompts shut down on 2026-11-30.
 *
 * Exit codes: 0 ok · 1 gate failed · 2 usage or environment error.
 */

import { parseArgs } from 'node:util'
import { createInterface } from 'node:readline/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'

import { CdpUnavailableError, NoTargetError, DEFAULT_PORT, DEFAULT_MATCH } from '../src/cdp.mjs'
import { runCapture, listConflictFiles, readStore, countVersions, resolveStorePath, highestVersion } from '../src/capture.mjs'
import { scan, formatScan, ScanPathError } from '../src/scan.mjs'
import {
  INDEX_FILE,
  INDEX_SIG_FILE,
  createPromptResolver,
  generateSigningKeyPair,
  signStore,
  substitute,
  verifyIndexSignature,
} from '../src/resolve.mjs'
import { TARGETS, compilePromptIR, toPromptIR } from '../src/ir.mjs'
import {
  countdownLine,
  daysUntilShutdown,
  isPastShutdown,
  SHUTDOWN_LABEL,
  SOURCE_URL,
  DEPRECATIONS_URL,
  ANNOUNCED_ON,
} from '../src/deadline.mjs'

const EXIT_OK = 0
const EXIT_GATE = 1
const EXIT_ERROR = 2

const HELP = `pmpt-eject — manage, sign, verify, compile, and shadow-check rescued OpenAI prompt stores.

USAGE
  pmpt-eject capture [options]                    rescue prompts from a logged-in Chrome
  pmpt-eject scan [dir] [options]                 find pmpt_ ids in your code, flag unrescued ones
  pmpt-eject doctor [dir] [options]               shutdown status + store and scan summary
  pmpt-eject sign [dir] [options]                 pin sha256 hashes and sign index.json (DSSE v1.0)
  pmpt-eject verify [dir] [options]               verify index.json.sig and pinned prompt sha256s
  pmpt-eject compile <id> --to <target> [options] compile a prompt to another provider payload
  pmpt-eject shadow <id> --shadow <v> [options]   compare {{var}} resolution against a candidate version
  pmpt-eject --help | --version

capture
  --port <n>            DevTools port (default ${DEFAULT_PORT})
  --out <dir>           store directory (default prompts)
  --match <str>         tab URL substring to attach to (default ${DEFAULT_MATCH})
  --target <n>          pick tab n when several match, instead of being asked
  --record <file>       also write the raw CDP transcript to <file> (jsonl)

scan
  --strict              exit 1 if any id is STRANDED (CI gate)
  --prompts <dir>       store to check against (default <dir>/prompts)
  --json                machine-readable output

doctor
  --prompts <dir>       store to check against (default <dir>/prompts)

sign
  --key <pem>           Ed25519 private key PEM path
  --keygen <prefix>     generate <prefix>.key.pem and <prefix>.pub.pem, then sign
  --key-id <id>         override the DSSE keyid written to index.json.sig

verify
  --pubkey <pem>        Ed25519 public key PEM path (required)
  --expected-key-id <id> require a matching DSSE keyid
  --json                machine-readable output

compile
  --to <target>         ${TARGETS.join(' | ')} (required)
  --prompts <dir>       store directory (default prompts)
  --version <v>         prompt version (default latest)
  --var <k=v>           substitute variable (repeatable)
  --model <m>           target provider model override
  --strict              exit 1 if compilation produces lossy warnings

shadow
  --shadow <v>          candidate version to compare against (required)
  --prompts <dir>       store directory (default prompts)
  --primary <v>         primary version (default latest)
  --var <k=v>           substitute variable (repeatable)
  --json                machine-readable output

EXIT CODES
  0 ok · 1 gate failed · 2 usage or environment error

v1/prompts shut down on ${SHUTDOWN_LABEL}. Capture only helps while a tab still
holds cached data; the resolver, signing, IR compilers, and shadow checks keep
working against your own store indefinitely.

  ${SOURCE_URL}
`

function fail(message, code = EXIT_ERROR) {
  process.stderr.write(`${message}\n`)
  process.exitCode = code
  return code
}

/** @param {string[]} argv */
export async function main(argv = process.argv.slice(2)) {
  const command = argv[0] && !argv[0].startsWith('-') ? argv[0] : null
  const rest = command ? argv.slice(1) : argv

  if (argv.length === 0) {
    process.stdout.write(HELP)
    return fail('No command given.', EXIT_ERROR)
  }
  if (argv.includes('--help') || argv.includes('-h') || command === 'help') {
    process.stdout.write(HELP)
    return EXIT_OK
  }
  if ((!command && (argv.includes('--version') || argv.includes('-v'))) || command === 'version') {
    const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
    process.stdout.write(`${pkg.version}\n`)
    return EXIT_OK
  }
  if (!command) return fail(`Expected a command. Run \`pmpt-eject --help\`.`)

  switch (command) {
    case 'capture':
      return cmdCapture(rest)
    case 'scan':
      return cmdScan(rest)
    case 'doctor':
      return cmdDoctor(rest)
    case 'sign':
      return cmdSign(rest)
    case 'verify':
      return cmdVerify(rest)
    case 'compile':
      return cmdCompile(rest)
    case 'shadow':
      return cmdShadow(rest)
    default:
      return fail(`Unknown command "${command}". Run \`pmpt-eject --help\`.`)
  }
}

function parse(rest, options) {
  try {
    return parseArgs({ args: rest, options, allowPositionals: true, strict: true })
  } catch (err) {
    fail(`${err.message}\nRun \`pmpt-eject --help\`.`)
    return null
  }
}

async function cmdCapture(rest) {
  const parsed = parse(rest, {
    port: { type: 'string' },
    out: { type: 'string' },
    match: { type: 'string' },
    target: { type: 'string' },
    record: { type: 'string' },
  })
  if (!parsed) return EXIT_ERROR
  const { values } = parsed

  const port = values.port ? Number(values.port) : DEFAULT_PORT
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return fail(`--port must be a port number, got "${values.port}".`)
  }
  const targetIndex = values.target === undefined ? null : Number(values.target)
  if (
    values.target !== undefined &&
    (values.target.trim() === '' || !Number.isInteger(targetIndex) || targetIndex < 0)
  ) {
    return fail(`--target must be a non-negative whole number, got "${values.target}".`)
  }
  const out = values.out ?? 'prompts'

  if (isPastShutdown()) {
    process.stderr.write(
      `note: ${countdownLine()}\n      Running anyway in case your tab still has data cached.\n\n`,
    )
  } else {
    process.stdout.write(`${countdownLine()}\n\n`)
  }

  const controller = new AbortController()
  const onSigint = () => {
    process.stderr.write('\nstopping…\n')
    controller.abort()
  }
  process.on('SIGINT', onSigint)
  process.on('SIGTERM', onSigint)

  const choose = async (targets) => {
    if (!process.stdin.isTTY) {
      throw new NoTargetError(
        [
          `${targets.length} tabs match. Re-run with --target <n>:`,
          ...targets.map((t, i) => `  ${i}  ${t.title || '(untitled)'} — ${t.url}`),
        ].join('\n'),
        { targets },
      )
    }
    process.stdout.write(`${targets.length} matching tabs:\n`)
    targets.forEach((t, i) => process.stdout.write(`  ${i}  ${t.title || '(untitled)'} — ${t.url}\n`))
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    try {
      for (;;) {
        const answer = (await rl.question(`which tab? [0-${targets.length - 1}] `)).trim()
        const n = Number(answer === '' ? '0' : answer)
        if (Number.isInteger(n) && n >= 0 && n < targets.length) return n
        process.stdout.write(`please enter a number between 0 and ${targets.length - 1}.\n`)
      }
    } finally {
      rl.close()
    }
  }

  try {
    const result = await runCapture({
      port,
      out,
      match: values.match ?? DEFAULT_MATCH,
      targetIndex,
      record: values.record ?? null,
      choose,
      signal: controller.signal,
    })

    process.stdout.write('\n')
    if (result.prompts === 0) {
      process.stdout.write(
        [
          `No prompts captured. ${result.bodiesSeen} response body/bodies were inspected.`,
          `That usually means the tab did not load any prompt data while this was attached.`,
          `Open https://platform.openai.com/prompts, click into each prompt (and each version),`,
          `then re-run — the content only crosses the wire when the dashboard renders it.`,
        ].join('\n') + '\n',
      )
      return EXIT_OK
    }
    process.stdout.write(
      `captured ${result.prompts} prompt(s) / ${result.versions} version(s) into ${path.resolve(out)}${path.sep}\n`,
    )
    process.stdout.write(`  ${result.addedVersions} new version(s) this run\n`)
    for (const f of result.files) process.stdout.write(`  ${f}\n`)
    if (result.conflicts) {
      process.stderr.write(
        `\nwarning: ${result.conflicts} version(s) already on disk had different content and were NOT overwritten.\n` +
          result.conflictFiles.map((f) => `  ${f}\n`).join('') +
          `Review those files and merge by hand.\n`,
      )
    }
    if (result.recorded) process.stdout.write(`  transcript: ${result.recorded} CDP frame(s) -> ${values.record}\n`)
    process.stdout.write(`\nNext: \`pmpt-eject scan .\` to find any ids in your code that are still stranded.\n`)
    return EXIT_OK
  } catch (err) {
    if (err instanceof CdpUnavailableError || err instanceof NoTargetError) return fail(err.message)
    return fail(`capture failed: ${err.message}`)
  } finally {
    process.off('SIGINT', onSigint)
    process.off('SIGTERM', onSigint)
  }
}

async function cmdScan(rest) {
  const parsed = parse(rest, {
    strict: { type: 'boolean', default: false },
    prompts: { type: 'string' },
    json: { type: 'boolean', default: false },
  })
  if (!parsed) return EXIT_ERROR
  const { values, positionals } = parsed
  const dir = positionals[0] ?? '.'

  try {
    const result = await scan(dir, { promptsDir: values.prompts })
    if (values.json) {
      process.stdout.write(`${JSON.stringify(
        {
          root: result.root,
          promptsDir: result.promptsDir,
          filesScanned: result.filesScanned,
          captured: result.capturedCount,
          stranded: result.stranded.length,
          results: result.results,
        },
        null,
        2,
      )}\n`)
    } else {
      process.stdout.write(`${formatScan(result, { color: process.stdout.isTTY })}\n`)
    }

    if (result.stranded.length && !values.json) {
      process.stderr.write(
        `\n${result.stranded.length} id(s) have no captured content. Run \`pmpt-eject capture\` with those prompts open in your dashboard.\n`,
      )
    }
    if (values.strict && result.stranded.length) {
      if (!values.json) {
        process.stderr.write(`--strict: failing because ${result.stranded.length} id(s) are stranded.\n`)
      }
      process.exitCode = EXIT_GATE
      return EXIT_GATE
    }
    return EXIT_OK
  } catch (err) {
    if (err instanceof ScanPathError) return fail(err.message)
    return fail(`scan failed: ${err.message}`)
  }
}

async function cmdDoctor(rest) {
  const parsed = parse(rest, { prompts: { type: 'string' } })
  if (!parsed) return EXIT_ERROR
  const { values, positionals } = parsed
  const dir = positionals[0] ?? '.'
  const days = daysUntilShutdown()

  const lines = []
  lines.push('pmpt-eject doctor')
  lines.push('')
  lines.push(`deadline   ${SHUTDOWN_LABEL} — v1/prompts shuts down`)
  lines.push(
    `remaining  ${days > 0 ? `${days} day${days === 1 ? '' : 's'}` : `PASSED ${Math.abs(days)} day${Math.abs(days) === 1 ? '' : 's'} ago`}`,
  )
  lines.push(`announced  ${ANNOUNCED_ON}`)
  lines.push(`source     ${SOURCE_URL}`)
  lines.push(`           ${DEPRECATIONS_URL}`)
  lines.push('')

  const promptsDir = path.resolve(values.prompts ?? path.join(path.resolve(dir), 'prompts'))
  let store
  try {
    store = await readStore(promptsDir)
  } catch (err) {
    lines.push(`store      UNREADABLE — ${err.message}`)
    process.stdout.write(`${lines.join('\n')}\n`)
    return fail('doctor: the prompt store could not be read (see above).')
  }

  if (!store.prompts.size) {
    lines.push(`store      none at ${promptsDir}`)
    lines.push(`           nothing has been rescued yet — run \`pmpt-eject capture\``)
  } else {
    lines.push(`store      ${promptsDir}`)
    lines.push(`           ${store.prompts.size} prompt(s), ${countVersions(store)} version(s), captured ${store.capturedAt ?? 'unknown'}`)
    if (store.missingFiles.length) {
      lines.push(`           WARNING: ${store.missingFiles.length} file(s) listed in index.json are missing: ${store.missingFiles.join(', ')}`)
    }
    const conflicts = await listConflictFiles(promptsDir)
    if (conflicts.length) {
      lines.push(`           WARNING: unmerged conflicts in ${conflicts.join(', ')}`)
    }
  }
  lines.push('')

  let scanResult = null
  try {
    scanResult = await scan(dir, { promptsDir })
  } catch (err) {
    lines.push(`scan       could not scan ${path.resolve(dir)}: ${err.message}`)
  }

  if (scanResult) {
    lines.push(`scan       ${scanResult.root}`)
    lines.push(`           ${scanResult.filesScanned} file(s) scanned, ${scanResult.results.length} unique pmpt_ id(s) referenced`)
    lines.push(`           ${scanResult.capturedCount} CAPTURED, ${scanResult.stranded.length} STRANDED`)
    for (const s of scanResult.stranded.slice(0, 10)) {
      lines.push(`           STRANDED ${s.id}  ${s.refs[0].file}:${s.refs[0].line}`)
    }
    if (scanResult.stranded.length > 10) {
      lines.push(`           …and ${scanResult.stranded.length - 10} more (run \`pmpt-eject scan\`)`)
    }
  }

  lines.push('')
  if (scanResult && scanResult.stranded.length) {
    const past = isPastShutdown()
    lines.push(
      past
        ? `verdict    NOT SAFE — ${scanResult.stranded.length} id(s) in your code broke when v1/prompts shut down on ${SHUTDOWN_LABEL}.`
        : `verdict    NOT SAFE — ${scanResult.stranded.length} id(s) in your code would break on ${SHUTDOWN_LABEL}.`,
    )
    lines.push(
      past
        ? `           Next: restore those prompt bodies into ${promptsDir} and verify with \`pmpt-eject scan --strict\`.`
        : `           Next: \`pmpt-eject capture\` with those prompts open in your dashboard.`,
    )
  } else if (scanResult && scanResult.results.length) {
    lines.push(`verdict    SAFE — every pmpt_ id in this tree has captured content on disk.`)
    lines.push(`           Next: swap client.responses.create({ prompt: … }) for createPromptResolver().expand(…).`)
  } else {
    lines.push(`verdict    no pmpt_ ids referenced in this tree.`)
  }

  process.stdout.write(`${lines.join('\n')}\n`)
  return EXIT_OK
}

function parseVars(entries) {
  const vars = {}
  for (const item of entries ?? []) {
    const eq = item.indexOf('=')
    if (eq <= 0) {
      fail(`--var must be in key=value format, got "${item}".`)
      return null
    }
    vars[item.slice(0, eq)] = item.slice(eq + 1)
  }
  return vars
}

async function cmdSign(rest) {
  const parsed = parse(rest, {
    key: { type: 'string' },
    keygen: { type: 'string' },
    'key-id': { type: 'string' },
  })
  if (!parsed) return EXIT_ERROR
  const { values, positionals } = parsed
  const dir = path.resolve(positionals[0] ?? 'prompts')

  if (!values.key && !values.keygen) {
    return fail('sign requires either --key <pem> or --keygen <out-prefix>.')
  }
  if (values.key && values.keygen) {
    return fail('Pass either --key or --keygen, not both.')
  }

  try {
    let privateKeyPem
    let generated = null
    if (values.keygen) {
      await readFile(path.join(dir, INDEX_FILE))
      const prefix = path.resolve(values.keygen)
      const privPath = `${prefix}.key.pem`
      const pubPath = `${prefix}.pub.pem`
      await mkdir(path.dirname(prefix), { recursive: true })
      const kp = generateSigningKeyPair()
      await writeFile(privPath, kp.privateKeyPem, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      await writeFile(pubPath, kp.publicKeyPem, { encoding: 'utf8', flag: 'wx' })
      privateKeyPem = kp.privateKeyPem
      generated = { privPath, pubPath }
    } else {
      privateKeyPem = await readFile(values.key, 'utf8')
    }

    const result = await signStore(dir, privateKeyPem, { keyId: values['key-id'] })
    const keyId = result.envelope.signatures[0]?.keyid ?? 'unknown'
    const signedCount = (result.index.prompts ?? []).filter((m) => m?.id).length
    if (generated) {
      process.stdout.write(`generated private key: ${generated.privPath}\n`)
      process.stdout.write(`generated public key:  ${generated.pubPath}\n`)
    }
    process.stdout.write(
      `signed ${signedCount} prompt(s) in ${dir}\n` +
        `  keyid:     ${keyId}\n` +
        `  signature: ${path.join(dir, result.signatureFile)}\n`,
    )
    return EXIT_OK
  } catch (err) {
    return fail(`sign failed: ${err.message}`)
  }
}

async function cmdVerify(rest) {
  const parsed = parse(rest, {
    pubkey: { type: 'string' },
    'expected-key-id': { type: 'string' },
    json: { type: 'boolean', default: false },
  })
  if (!parsed) return EXIT_ERROR
  const { values, positionals } = parsed
  const dir = path.resolve(positionals[0] ?? 'prompts')

  if (!values.pubkey) return fail('verify requires --pubkey <pem>.')

  let pubKeyPem
  try {
    pubKeyPem = await readFile(values.pubkey, 'utf8')
  } catch (err) {
    return fail(`Could not read public key ${values.pubkey}: ${err.message}`)
  }

  const reportInvalid = (reason, promptChecks = []) => {
    if (values.json) {
      process.stdout.write(`${JSON.stringify({ valid: false, dir, keyId: null, reason, promptChecks }, null, 2)}\n`)
    } else {
      process.stderr.write(`INVALID  ${dir}: ${reason}\n`)
    }
    process.exitCode = EXIT_GATE
    return EXIT_GATE
  }

  let rawIndex
  try {
    rawIndex = await readFile(path.join(dir, INDEX_FILE))
  } catch (err) {
    return fail(`Could not read ${path.join(dir, INDEX_FILE)}: ${err.message}`)
  }

  let envelope
  try {
    envelope = JSON.parse(await readFile(path.join(dir, INDEX_SIG_FILE), 'utf8'))
  } catch (err) {
    return reportInvalid(`Could not read valid ${INDEX_SIG_FILE}: ${err.message}`)
  }

  let checked
  try {
    checked = verifyIndexSignature(rawIndex, envelope, pubKeyPem, {
      expectedKeyId: values['expected-key-id'],
    })
  } catch (err) {
    return fail(`verify failed: ${err.message}`)
  }
  if (!checked.valid) return reportInvalid(checked.reason)

  let index
  try {
    index = JSON.parse(rawIndex.toString('utf8'))
  } catch (err) {
    return fail(`${INDEX_FILE} is not valid JSON: ${err.message}`)
  }
  if (!Array.isArray(index.prompts)) {
    return fail(`${INDEX_FILE} in ${dir} has no "prompts" array.`)
  }

  const promptChecks = []
  for (const meta of index.prompts) {
    if (!meta?.id) continue
    const file = meta.file ?? `${meta.id}.json`
    let filePath
    try {
      filePath = resolveStorePath(dir, file, { source: dir })
    } catch (err) {
      return reportInvalid(err.message, promptChecks)
    }
    if (typeof meta.sha256 === 'string' && meta.sha256) {
      let bytes
      try {
        bytes = await readFile(filePath)
      } catch (err) {
        promptChecks.push({ id: meta.id, file, ok: false, reason: err.message })
        return reportInvalid(`${file} could not be read: ${err.message}`, promptChecks)
      }
      const actual = createHash('sha256').update(bytes).digest('hex')
      if (actual !== meta.sha256) {
        promptChecks.push({ id: meta.id, file, ok: false, expected: meta.sha256, actual })
        return reportInvalid(`${file} failed SHA-256 verification (expected ${meta.sha256}, got ${actual}).`, promptChecks)
      }
      promptChecks.push({ id: meta.id, file, ok: true, sha256: actual })
    } else {
      promptChecks.push({ id: meta.id, file, ok: true, sha256: null })
    }
  }

  if (values.json) {
    process.stdout.write(
      `${JSON.stringify({ valid: true, dir, keyId: checked.keyId, promptsVerified: promptChecks.length, promptChecks }, null, 2)}\n`,
    )
  } else {
    process.stdout.write(`VALID  ${dir} (keyid ${checked.keyId}, ${promptChecks.length} prompt file(s) checked)\n`)
  }
  return EXIT_OK
}

async function cmdCompile(rest) {
  const parsed = parse(rest, {
    to: { type: 'string' },
    prompts: { type: 'string' },
    version: { type: 'string' },
    var: { type: 'string', multiple: true, default: [] },
    model: { type: 'string' },
    strict: { type: 'boolean', default: false },
  })
  if (!parsed) return EXIT_ERROR
  const { values, positionals } = parsed
  const id = positionals[0]
  if (!id) return fail('compile requires a prompt id.')
  if (!values.to || !TARGETS.includes(values.to)) {
    return fail(`--to must be one of: ${TARGETS.join(', ')}.`)
  }
  const variables = parseVars(values.var)
  if (!variables) return EXIT_ERROR

  const promptsDir = path.resolve(values.prompts ?? 'prompts')
  try {
    const store = await readStore(promptsDir)
    const prompt = store.prompts.get(id)
    if (!prompt) {
      const available = [...store.prompts.keys()]
      const hint = available.length ? `Available ids: ${available.join(', ')}` : `Store at ${promptsDir} is empty.`
      return fail(`Prompt "${id}" is not in the store at ${promptsDir}. ${hint}`)
    }
    const availableVersions = [...prompt.versions.keys()]
    const wanted = values.version ?? prompt.latest ?? highestVersion(availableVersions)
    if (!wanted || !prompt.versions.has(wanted)) {
      return fail(
        `Prompt "${id}" has no version "${wanted ?? '(latest)'}". Available versions: ${availableVersions.length ? availableVersions.join(', ') : '(none)'}.`,
      )
    }

    const ir = toPromptIR({ ...prompt.versions.get(wanted), id, version: wanted })
    const unresolved = new Set()
    if (typeof ir.instructions === 'string') {
      ir.instructions = substitute(ir.instructions, variables, unresolved)
    }
    ir.messages = ir.messages.map((m) => ({
      ...m,
      content: substitute(m.content, variables, unresolved),
    }))
    ir.unresolved = [...unresolved].sort()

    const compiled = compilePromptIR(ir, values.to, values.model ? { model: values.model } : {})
    process.stdout.write(`${JSON.stringify(compiled, null, 2)}\n`)
    if (values.strict && compiled.lossy) {
      const lossyCount = compiled.warnings.filter((w) => w.severity !== 'info').length
      process.stderr.write(`--strict: failing because compilation produced ${lossyCount} lossy warning(s).\n`)
      process.exitCode = EXIT_GATE
      return EXIT_GATE
    }
    return EXIT_OK
  } catch (err) {
    return fail(`compile failed: ${err.message}`)
  }
}

async function cmdShadow(rest) {
  const parsed = parse(rest, {
    shadow: { type: 'string' },
    prompts: { type: 'string' },
    primary: { type: 'string' },
    var: { type: 'string', multiple: true, default: [] },
    json: { type: 'boolean', default: false },
  })
  if (!parsed) return EXIT_ERROR
  const { values, positionals } = parsed
  const id = positionals[0]
  if (!id) return fail('shadow requires a prompt id.')
  if (!values.shadow) return fail('shadow requires --shadow <version>.')
  const variables = parseVars(values.var)
  if (!variables) return EXIT_ERROR

  const promptsDir = path.resolve(values.prompts ?? 'prompts')
  try {
    const resolver = createPromptResolver({ source: promptsDir, onWarning: () => {} })
    const report = await resolver.shadowCheck({
      id,
      primaryVersion: values.primary,
      shadowVersion: values.shadow,
      variables,
    })
    if (values.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    } else {
      const badge = report.ok ? 'OK' : 'FAIL'
      const lines = [
        `${badge}  ${report.promptId}: ${report.primaryVersion} -> ${report.shadowVersion}`,
      ]
      if (report.error) lines.push(`  error:   ${report.error}`)
      if (report.addedUnresolved.length) lines.push(`  added:   ${report.addedUnresolved.join(', ')}`)
      if (report.removedUnresolved.length) lines.push(`  removed: ${report.removedUnresolved.join(', ')}`)
      if (report.shadowUnresolved.length) lines.push(`  unresolved: ${report.shadowUnresolved.join(', ')}`)
      process.stdout.write(`${lines.join('\n')}\n`)
    }
    if (!report.ok) {
      process.exitCode = EXIT_GATE
      return EXIT_GATE
    }
    return EXIT_OK
  } catch (err) {
    return fail(`shadow failed: ${err.message}`)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const code = await main()
    if (process.exitCode === undefined) process.exitCode = code
  } catch (err) {
    // Nothing should reach here; if it does, it is still not a stack trace.
    process.stderr.write(`pmpt-eject: ${err?.message ?? err}\n`)
    process.exitCode = EXIT_ERROR
  }
}
