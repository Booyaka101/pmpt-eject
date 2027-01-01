import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.join(here, '..')
const BIN = path.join(root, 'bin', 'pmpt-eject.mjs')
const REPO = path.join(here, 'fixtures', 'repo')

/** Async spawn — never spawnSync, so an in-process server can still answer. */
function run(args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd: opts.cwd ?? root, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => (stdout += d))
    child.stderr.on('data', (d) => (stderr += d))
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, stdout, stderr }))
  })
}

/** A port nothing is listening on. */
async function closedPort() {
  const server = createServer()
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const { port } = server.address()
  await new Promise((r) => server.close(r))
  return port
}

describe('pmpt-eject --help / --version', () => {
  test('--help exits 0 and documents all commands', async () => {
    const { code, stdout } = await run(['--help'])
    assert.equal(code, 0)
    for (const cmd of ['capture', 'scan', 'doctor', 'sign', 'verify', 'compile', 'shadow']) {
      assert.match(stdout, new RegExp(`pmpt-eject ${cmd}`))
    }
    assert.match(stdout, /November 30, 2026/)
    assert.match(stdout, /0 ok · 1 gate failed · 2 usage or environment error/)
  })

  test('--version prints the package version', async () => {
    const { code, stdout } = await run(['--version'])
    assert.equal(code, 0)
    assert.match(stdout.trim(), /^\d+\.\d+\.\d+$/)
  })

  test('no arguments prints help and exits 2', async () => {
    const { code, stdout } = await run([])
    assert.equal(code, 2)
    assert.match(stdout, /USAGE/)
  })

  test('an unknown command exits 2 with a pointer to --help', async () => {
    const { code, stderr } = await run(['frobnicate'])
    assert.equal(code, 2)
    assert.match(stderr, /Unknown command "frobnicate"/)
    assert.doesNotMatch(stderr, /at .*\n\s+at /, 'no stack trace')
  })

  test('an unknown flag exits 2 without a stack trace', async () => {
    const { code, stderr } = await run(['scan', REPO, '--nope'])
    assert.equal(code, 2)
    assert.match(stderr, /--nope/)
    assert.doesNotMatch(stderr, /at .*\n\s+at /)
  })
})

describe('pmpt-eject scan', () => {
  test('prints the seeded ids with the right badges and exits 0', async () => {
    const { code, stdout } = await run(['scan', REPO])
    assert.equal(code, 0)
    assert.match(stdout, /CAPTURED {2}pmpt_abc/)
    assert.match(stdout, /STRANDED {2}pmpt_def/)
    assert.match(stdout, /STRANDED {2}pmpt_ghi789/)
    assert.match(stdout, /src\/support\.ts:6:20/)
    assert.match(stdout, /workers\/digest\.py:3:21/)
    assert.doesNotMatch(stdout, /pmpt_vendorshouldbeskipped/)
    assert.doesNotMatch(stdout, /pmpt_distshouldbeskipped/)
  })

  test('--strict is the CI gate: exit 1 while anything is stranded', async () => {
    const { code, stderr } = await run(['scan', REPO, '--strict'])
    assert.equal(code, 1)
    assert.match(stderr, /--strict: failing because 2 id\(s\) are stranded\./)
  })

  test('--strict exits 0 when every id is captured', async () => {
    // src/ references pmpt_abc and pmpt_def; both are in test/fixtures/prompts.
    const { code, stdout } = await run([
      'scan',
      path.join(REPO, 'src'),
      '--strict',
      '--prompts',
      path.join(here, 'fixtures', 'prompts'),
    ])
    assert.equal(code, 0)
    assert.match(stdout, /2 unique id\(s\) in \d+ file\(s\): 2 captured, 0 stranded\./)
  })

  test('--json is machine readable', async () => {
    const { code, stdout } = await run(['scan', REPO, '--json'])
    assert.equal(code, 0)
    const parsed = JSON.parse(stdout)
    assert.equal(parsed.captured, 1)
    assert.equal(parsed.stranded, 2)
    assert.equal(parsed.results.length, 3)
  })

  test('a missing directory exits 2 with one clear line', async () => {
    const { code, stderr } = await run(['scan', path.join(REPO, 'nowhere')])
    assert.equal(code, 2)
    assert.match(stderr, /No such directory/)
    assert.doesNotMatch(stderr, /at .*\n\s+at /)
  })
})

describe('pmpt-eject doctor', () => {
  test('prints the countdown, the source and a scan summary', async () => {
    const { code, stdout } = await run(['doctor', REPO])
    assert.equal(code, 0)
    assert.match(stdout, /deadline {3}November 30, 2026/)
    assert.match(stdout, /remaining {2}(\d+ days?|PASSED)/)
    assert.match(stdout, /developers\.openai\.com\/api\/docs\/guides\/prompting\/migrate-from-prompt-object/)
    assert.match(stdout, /1 CAPTURED, 2 STRANDED/)
    assert.match(stdout, /verdict {4}NOT SAFE/)
  })

  test('says SAFE when nothing is stranded', async () => {
    const { code, stdout } = await run([
      'doctor',
      path.join(REPO, 'src'),
      '--prompts',
      path.join(here, 'fixtures', 'prompts'),
    ])
    assert.equal(code, 0)
    assert.match(stdout, /2 CAPTURED, 0 STRANDED/)
    assert.match(stdout, /verdict {4}SAFE/)
  })

  test('tells you to capture when no store exists', async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'pmpt-eject-doc-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    await writeFile(path.join(dir, 'app.js'), "'pmpt_zzz'\n", 'utf8')

    const { code, stdout } = await run(['doctor', dir])
    assert.equal(code, 0)
    assert.match(stdout, /nothing has been rescued yet/)
    assert.match(stdout, /verdict {4}NOT SAFE/)
  })
})

describe('pmpt-eject capture without Chrome', () => {
  test('a closed debugging port gives the one-line fix and exits 2', async () => {
    const port = await closedPort()
    const { code, stderr } = await run(['capture', '--port', String(port)])
    assert.equal(code, 2)
    assert.match(stderr, new RegExp(`Chrome is not listening on 127\\.0\\.0\\.1:${port}`))
    assert.match(stderr, /--remote-debugging-port=/)
    assert.doesNotMatch(stderr, /at .*\n\s+at /, 'no stack trace')
  })

  test('a bad --port is rejected before anything is attempted', async () => {
    const { code, stderr } = await run(['capture', '--port', 'banana'])
    assert.equal(code, 2)
    assert.match(stderr, /--port must be a port number/)
  })

  test('negative and empty --target values are rejected up front', async () => {
    for (const bad of ['--target=-1', '--target=']) {
      const { code, stderr } = await run(['capture', bad])
      assert.equal(code, 2)
      assert.match(stderr, /--target must be a non-negative whole number/)
    }
    const split = await run(['capture', '--target', '-1'])
    assert.equal(split.code, 2)
  })
})

describe('pmpt-eject sign / verify / compile / shadow', () => {
  const FIXTURE_PROMPTS = path.join(here, 'fixtures', 'prompts')

  test('sign --keygen and verify round-trip, and detect tampering or wrong keyid', async (t) => {
    const tmp = await mkdtemp(path.join(tmpdir(), 'pmpt-eject-cli-sig-'))
    t.after(() => rm(tmp, { recursive: true, force: true }))
    const storeDir = path.join(tmp, 'prompts')
    const keyPrefix = path.join(tmp, 'keys', 'prompts')
    await cp(FIXTURE_PROMPTS, storeDir, { recursive: true })

    const signed = await run(['sign', storeDir, '--keygen', keyPrefix])
    assert.equal(signed.code, 0, signed.stderr)
    assert.match(signed.stdout, /signed 2 prompt\(s\)/)

    const pubPath = `${keyPrefix}.pub.pem`
    const privPath = `${keyPrefix}.key.pem`
    const verified = await run(['verify', storeDir, '--pubkey', pubPath])
    assert.equal(verified.code, 0, verified.stderr)
    assert.match(verified.stdout, /^VALID /)

    // Expected keyid mismatch exits 1
    const badKeyId = await run(['verify', storeDir, '--pubkey', pubPath, '--expected-key-id', 'sha256:nope', '--json'])
    assert.equal(badKeyId.code, 1)
    assert.equal(JSON.parse(badKeyId.stdout).valid, false)

    // Re-signing with --key and custom --key-id works
    const resigned = await run(['sign', storeDir, '--key', privPath, '--key-id', 'release-key-1'])
    assert.equal(resigned.code, 0, resigned.stderr)
    const verifiedCustom = await run(['verify', storeDir, '--pubkey', pubPath, '--expected-key-id', 'release-key-1', '--json'])
    assert.equal(verifiedCustom.code, 0, verifiedCustom.stderr)
    const parsed = JSON.parse(verifiedCustom.stdout)
    assert.equal(parsed.valid, true)
    assert.equal(parsed.keyId, 'release-key-1')
    assert.equal(parsed.promptsVerified, 2)

    // Tampering with a prompt file fails verify with exit 1
    const pFile = path.join(storeDir, 'support-triage.pmpt_abc.json')
    await writeFile(pFile, (await readFile(pFile, 'utf8')).replace('support agent', 'evil agent'), 'utf8')
    const tampered = await run(['verify', storeDir, '--pubkey', pubPath])
    assert.equal(tampered.code, 1)
    assert.match(tampered.stderr, /SHA-256 verification/)

    // Usage errors exit 2
    assert.equal((await run(['sign', storeDir])).code, 2)
    assert.equal((await run(['sign', storeDir, '--key', privPath, '--keygen', keyPrefix])).code, 2)
    assert.equal((await run(['verify', storeDir])).code, 2)
  })

  test('compile handles --version without hijacking, all 3 targets, string input, --var, and --strict', async (t) => {
    const tmp = await mkdtemp(path.join(tmpdir(), 'pmpt-eject-cli-ir-'))
    t.after(() => rm(tmp, { recursive: true, force: true }))
    const storeDir = path.join(tmp, 'prompts')
    await cp(FIXTURE_PROMPTS, storeDir, { recursive: true })

    // --version 2 must reach compile, not print CLI version
    const anth = await run([
      'compile',
      'pmpt_abc',
      '--prompts',
      storeDir,
      '--version',
      '2',
      '--to',
      'anthropic',
      '--model',
      'claude-sonnet-4-5',
      '--var',
      'customer_name=Acme',
      '--strict',
    ])
    assert.equal(anth.code, 0, anth.stderr)
    const anthJson = JSON.parse(anth.stdout)
    assert.equal(anthJson.target, 'anthropic')
    assert.equal(anthJson.lossy, false)
    assert.equal(anthJson.payload.system, 'You are a support agent for Acme.')
    assert.ok(anthJson.warnings.some((w) => w.code === 'DEFAULT_MAX_TOKENS_APPLIED' && w.severity === 'info'))

    // --strict exits 1 when lossy warnings occur (missing var + unmapped OpenAI model)
    const strictFail = await run(['compile', 'pmpt_abc', '--prompts', storeDir, '--version', '3', '--to', 'xai-responses', '--strict'])
    assert.equal(strictFail.code, 1)
    assert.equal(JSON.parse(strictFail.stdout).lossy, true)

    // String-input prompt compiles cleanly to Gemini Interactions with input turns preserved
    await writeFile(
      path.join(storeDir, 'index.json'),
      JSON.stringify({
        schemaVersion: 1,
        prompts: [{ id: 'pmpt_str', name: 'str', file: 'str.pmpt_str.json', latest: '1' }],
      }),
      'utf8',
    )
    await writeFile(
      path.join(storeDir, 'str.pmpt_str.json'),
      JSON.stringify({
        id: 'pmpt_str',
        name: 'str',
        versions: { 1: { input: 'Hello {{name}}', max_output_tokens: 128 } },
      }),
      'utf8',
    )
    const gem = await run([
      'compile',
      'pmpt_str',
      '--prompts',
      storeDir,
      '--to',
      'gemini-interactions',
      '--model',
      'gemini-helium',
      '--var',
      'name=World=1',
      '--strict',
    ])
    assert.equal(gem.code, 0, gem.stderr)
    const gemJson = JSON.parse(gem.stdout)
    assert.equal(gemJson.target, 'gemini-interactions')
    assert.deepEqual(gemJson.payload.input, [{ role: 'user', content: 'Hello World=1' }])
    assert.equal(gemJson.lossy, false)

    // Path traversal meta.file is rejected cleanly without stack trace
    await writeFile(
      path.join(storeDir, 'index.json'),
      JSON.stringify({ schemaVersion: 1, prompts: [{ id: 'pmpt_bad', file: '../secrets.json', latest: '1' }] }),
      'utf8',
    )
    const trav = await run(['compile', 'pmpt_bad', '--prompts', storeDir, '--to', 'anthropic'])
    assert.equal(trav.code, 2)
    assert.match(trav.stderr, /Unsafe store resource path/)
    assert.doesNotMatch(trav.stderr, /at .*\n\s+at /)

    // Bad --to and bad --var exit 2
    assert.equal((await run(['compile', 'pmpt_abc', '--prompts', FIXTURE_PROMPTS, '--to', 'bogus'])).code, 2)
    assert.equal((await run(['compile', 'pmpt_abc', '--prompts', FIXTURE_PROMPTS, '--to', 'anthropic', '--var', 'noval'])).code, 2)
  })

  test('shadow detects unresolved regressions (exit 1) and passes when all vars are provided (exit 0)', async () => {
    const reg = await run([
      'shadow',
      'pmpt_abc',
      '--prompts',
      FIXTURE_PROMPTS,
      '--primary',
      '2',
      '--shadow',
      '3',
      '--var',
      'customer_name=Acme',
      '--json',
    ])
    assert.equal(reg.code, 1)
    const regReport = JSON.parse(reg.stdout)
    assert.equal(regReport.regressed, true)
    assert.deepEqual(regReport.addedUnresolved, ['issue'])

    const ok = await run([
      'shadow',
      'pmpt_abc',
      '--prompts',
      FIXTURE_PROMPTS,
      '--primary',
      '2',
      '--shadow',
      '3',
      '--var',
      'customer_name=Acme',
      '--var',
      'issue=billing',
    ])
    assert.equal(ok.code, 0, ok.stderr)
    assert.match(ok.stdout, /^OK {2}pmpt_abc: 2 -> 3/)

    assert.equal((await run(['shadow', 'pmpt_abc', '--prompts', FIXTURE_PROMPTS])).code, 2)
  })
})
