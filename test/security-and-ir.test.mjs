import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { createServer } from 'node:http'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  INDEX_FILE,
  INDEX_SIG_FILE,
  InvalidStoreError,
  SignatureVerificationError,
  createPromptResolver,
  dssePae,
  ed25519KeyId,
  generateSigningKeyPair,
  selectRolloutVersion,
  signIndex,
  signStore,
  stickyBucket,
  verifyIndexSignature,
} from '../src/resolve.mjs'
import {
  IR_VERSION,
  TARGETS,
  compilePromptIR,
  compileToAnthropic,
  compileToGeminiInteractions,
  compileToXaiResponses,
  toPromptIR,
} from '../src/ir.mjs'
import * as captureMod from '../src/capture.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE_PROMPTS = path.join(here, 'fixtures', 'prompts')
const silent = () => {}

async function copyFixtureStore() {
  const dir = await mkdtemp(path.join(tmpdir(), 'pmpt-eject-sec-'))
  await cp(FIXTURE_PROMPTS, dir, { recursive: true })
  return dir
}

describe('Ed25519 index.json verification (zero-dep node:crypto)', () => {
  test('signIndex / verifyIndexSignature verifies valid envelopes and rejects tampering or wrong keys', () => {
    const kp1 = generateSigningKeyPair()
    const kp2 = generateSigningKeyPair()
    const raw = '{"schemaVersion":1,"prompts":[]}\n'
    const env = signIndex(raw, kp1.privateKeyPem)

    assert.equal(ed25519KeyId(kp1.privateKeyPem), kp1.keyId)
    assert.equal(ed25519KeyId(kp1.publicKeyPem), kp1.keyId)
    assert.ok(dssePae(env.payloadType, Buffer.from(raw)).toString('utf8').startsWith('DSSEv1 '))

    assert.deepEqual(verifyIndexSignature(raw, env, kp1.publicKeyPem), { valid: true, keyId: kp1.keyId })

    // Wrong key rejected
    const wrong = verifyIndexSignature(raw, env, kp2.publicKeyPem)
    assert.equal(wrong.valid, false)
    assert.match(wrong.reason, /verification failed/i)

    // Tampered index.json bytes rejected even with valid signature over old bytes
    const mismatch = verifyIndexSignature('{"schemaVersion":1,"prompts":[{"id":"pmpt_evil"}]}\n', env, kp1.publicKeyPem)
    assert.equal(mismatch.valid, false)
    assert.match(mismatch.reason, /do not match/i)

    // Tampered envelope payload rejected
    const tamperedEnv = { ...env, payload: Buffer.from('{"schemaVersion":2}\n').toString('base64') }
    assert.equal(verifyIndexSignature('{"schemaVersion":2}\n', tamperedEnv, kp1.publicKeyPem).valid, false)

    // Expected keyId mismatch rejected
    const wrongKeyId = verifyIndexSignature(raw, env, kp1.publicKeyPem, { expectedKeyId: 'sha256:other' })
    assert.equal(wrongKeyId.valid, false)

    // Non-Ed25519 key rejected loudly
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 })
    assert.throws(() => signIndex(raw, rsa.privateKey), TypeError)
    assert.throws(() => verifyIndexSignature(raw, env, rsa.publicKey), TypeError)
  })

  test('signStore + resolver verifies signed local store and catches tampered index or prompt files', async () => {
    const dir = await copyFixtureStore()
    try {
      const kp = generateSigningKeyPair()
      const wrongKp = generateSigningKeyPair()
      await signStore(dir, kp.privateKeyPem)

      // Valid key resolves cleanly
      const prompts = createPromptResolver({ source: dir, publicKey: kp.publicKeyPem, onWarning: silent })
      const expanded = await prompts.expand({ id: 'pmpt_abc', version: '2', variables: { customer_name: 'Acme' } })
      assert.equal(expanded.instructions, 'You are a support agent for Acme.')

      // Wrong key throws SignatureVerificationError
      const wrongResolver = createPromptResolver({ source: dir, publicKey: wrongKp.publicKeyPem, onWarning: silent })
      await assert.rejects(() => wrongResolver.expand({ id: 'pmpt_abc' }), SignatureVerificationError)

      // Missing signature file throws SignatureVerificationError
      const missingSig = createPromptResolver({
        source: dir,
        publicKey: kp.publicKeyPem,
        signatureFile: 'missing.sig',
        onWarning: silent,
      })
      await assert.rejects(() => missingSig.expand({ id: 'pmpt_abc' }), SignatureVerificationError)

      // Tampering with a prompt file is caught by meta.sha256 even though index.json.sig is untouched
      const promptFile = path.join(dir, 'support-triage.pmpt_abc.json')
      const origPrompt = await readFile(promptFile, 'utf8')
      await writeFile(promptFile, origPrompt.replace('support agent', 'evil agent'), 'utf8')
      const afterTamper = createPromptResolver({ source: dir, publicKey: kp.publicKeyPem, onWarning: silent })
      await assert.rejects(() => afterTamper.expand({ id: 'pmpt_abc', version: '2' }), SignatureVerificationError)

      // Re-signing after legitimate edit lets an active resolver hot-reload seamlessly
      let clock = 1000
      await writeFile(promptFile, origPrompt, 'utf8')
      await signStore(dir, kp.privateKeyPem)
      const live = createPromptResolver({
        source: dir,
        publicKey: kp.publicKeyPem,
        ttlMs: 100,
        now: () => clock,
        onWarning: silent,
      })
      const v1 = await live.expand({ id: 'pmpt_abc', version: '2', variables: { customer_name: 'Acme' } })
      assert.equal(v1.instructions, 'You are a support agent for Acme.')

      await writeFile(promptFile, origPrompt.replaceAll('support agent', 'vip agent'), 'utf8')
      await signStore(dir, kp.privateKeyPem)
      clock += 200
      await live.expand({ id: 'pmpt_abc', version: '2', variables: { customer_name: 'Acme' } })
      await live.settled()
      const v2 = await live.expand({ id: 'pmpt_abc', version: '2', variables: { customer_name: 'Acme' } })
      assert.equal(v2.instructions, 'You are a vip agent for Acme.')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('stale-while-revalidate keeps last verified copy when a remote refresh serves tampered index.json', async () => {
    const dir = await copyFixtureStore()
    const kp = generateSigningKeyPair()
    await signStore(dir, kp.privateKeyPem)

    const allowedFiles = new Map()
    for (const fileName of [INDEX_FILE, INDEX_SIG_FILE, 'support-triage.pmpt_abc.json', 'release-notes.pmpt_def.json']) {
      try {
        allowedFiles.set(fileName, await readFile(path.join(dir, fileName), 'utf8'))
      } catch {
        /* optional fixture file */
      }
    }

    let tamperIndex = false
    const server = createServer((req, res) => {
      const name = String(req.url ?? '').replace(/^\//, '')
      if (!allowedFiles.has(name)) {
        res.writeHead(404)
        res.end('not found')
        return
      }
      let body = allowedFiles.get(name)
      if (tamperIndex && name === INDEX_FILE) {
        body = body.replace('support-triage', 'tampered-triage')
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(body)
    })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const { port } = server.address()

    try {
      let clock = 10_000
      const warnings = []
      const resolver = createPromptResolver({
        source: `http://127.0.0.1:${port}`,
        publicKey: kp.publicKeyPem,
        ttlMs: 50,
        now: () => clock,
        onWarning: (m) => warnings.push(m),
      })

      const first = await resolver.expand({ id: 'pmpt_abc', version: '2', variables: { customer_name: 'Acme' } })
      assert.equal(first.instructions, 'You are a support agent for Acme.')

      tamperIndex = true
      clock += 100
      const stale = await resolver.expand({ id: 'pmpt_abc', version: '2', variables: { customer_name: 'Acme' } })
      await resolver.settled()
      assert.equal(stale.instructions, 'You are a support agent for Acme.')
      assert.ok(warnings.some((w) => /signature verification/i.test(w)), warnings.join('\n'))
    } finally {
      server.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('createPromptResolver rejects non-Ed25519 publicKey upfront', () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 })
    assert.throws(() => createPromptResolver({ source: FIXTURE_PROMPTS, publicKey: rsa.publicKey }), TypeError)
  })

  test('path traversal in meta.file is rejected by signStore, resolver, and readStore', async () => {
    const dir = await copyFixtureStore()
    const kp = generateSigningKeyPair()
    try {
      for (const badFile of ['../secrets.json', '/etc/passwd', '..\\secrets.json', 'ok\0.json', 'https://evil.example/a.json', '%2e%2e/secrets.json', '%2fetc%2fpasswd']) {
        await writeFile(
          path.join(dir, INDEX_FILE),
          JSON.stringify({ schemaVersion: 1, prompts: [{ id: 'pmpt_evil', file: badFile, latest: '1' }] }),
          'utf8',
        )
        await assert.rejects(() => signStore(dir, kp.privateKeyPem), InvalidStoreError)
        await assert.rejects(() => captureMod.readStore(dir), InvalidStoreError)
        const resolver = createPromptResolver({ source: dir, onWarning: silent })
        await assert.rejects(() => resolver.expand({ id: 'pmpt_evil' }), InvalidStoreError)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('signStore and Loader hash identical raw Buffer bytes (including UTF-8 BOM)', async () => {
    const dir = await copyFixtureStore()
    const kp = generateSigningKeyPair()
    try {
      const pFile = path.join(dir, 'support-triage.pmpt_abc.json')
      const orig = await readFile(pFile)
      await writeFile(pFile, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), orig]))
      // signStore writes raw sha256; verify resolver hashes raw bytes too (JSON.parse of BOM fails or passes consistently, never sha256 mismatch)
      await signStore(dir, kp.privateKeyPem)
      const resolver = createPromptResolver({ source: dir, publicKey: kp.publicKeyPem, onWarning: silent })
      await assert.rejects(
        () => resolver.expand({ id: 'pmpt_abc' }),
        (err) => {
          assert.ok(err instanceof InvalidStoreError, `expected InvalidStoreError (not SHA-256 mismatch), got ${err.name}: ${err.message}`)
          return true
        },
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('signed sha256 refresh deduplicates concurrent fetches and falls back to warm verified cache on failure', async () => {
    const dir = await copyFixtureStore()
    const kp = generateSigningKeyPair()
    await signStore(dir, kp.privateKeyPem)

    const files = new Map()
    const loadFiles = async () => {
      for (const name of [INDEX_FILE, INDEX_SIG_FILE, 'support-triage.pmpt_abc.json', 'release-notes.pmpt_def.json']) {
        files.set(name, await readFile(path.join(dir, name)))
      }
    }
    await loadFiles()

    let promptFetches = 0
    let promptGate = null
    let serveStalePrompt = false
    const server = createServer(async (req, res) => {
      const name = String(req.url ?? '').replace(/^\//, '')
      if (name === 'support-triage.pmpt_abc.json') {
        promptFetches++
        if (promptGate) await promptGate
        if (serveStalePrompt) {
          res.writeHead(503)
          res.end('unavailable')
          return
        }
      }
      const body = files.get(name)
      if (!body) {
        res.writeHead(404)
        res.end('not found')
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(body)
    })
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const { port } = server.address()

    try {
      const pFile = path.join(dir, 'support-triage.pmpt_abc.json')
      let clock = 10_000
      const warnings = []

      // Real concurrent race: index refreshes to new sha256, prompt still holds v1 hash
      const raceResolver = createPromptResolver({
        source: `http://127.0.0.1:${port}`,
        publicKey: kp.publicKeyPem,
        ttlMs: 1000,
        now: () => clock,
        onWarning: (m) => warnings.push(m),
      })
      const v1 = await raceResolver.expand({ id: 'pmpt_abc', version: '2', variables: { customer_name: 'Acme' } })
      assert.equal(v1.instructions, 'You are a support agent for Acme.')
      assert.equal(promptFetches, 1)

      // Re-sign v2 while keeping prompt delayed and verify concurrent calls fire exactly 1 prompt fetch
      await writeFile(pFile, (await readFile(pFile, 'utf8')).replaceAll('support agent', 'vip agent'), 'utf8')
      await signStore(dir, kp.privateKeyPem)
      await loadFiles()
      // First advance clock so index refreshes via expand(), keeping prompt fetch gated
      clock += 2000
      let gate2
      promptGate = new Promise((r) => (gate2 = r))
      promptFetches = 0
      // Call 1 triggers background index refresh
      await raceResolver.expand({ id: 'pmpt_abc', version: '2', variables: { customer_name: 'Acme' } })
      await new Promise((r) => setTimeout(r, 40))
      // Index has updated sha256; fire two concurrent expands while promptGate blocks
      const c1 = raceResolver.expand({ id: 'pmpt_abc', version: '2', variables: { customer_name: 'Acme' } })
      const c2 = raceResolver.expand({ id: 'pmpt_abc', version: '2', variables: { customer_name: 'Acme' } })
      await new Promise((r) => setTimeout(r, 40))
      assert.equal(promptFetches, 1, `expected 1 deduplicated prompt fetch, got ${promptFetches}`)
      gate2()
      const [r1, r2] = await Promise.all([c1, c2])
      assert.equal(r1.instructions, 'You are a vip agent for Acme.')
      assert.equal(r2.instructions, 'You are a vip agent for Acme.')
      promptGate = null

      // Now simulate signed index update where prompt fetch returns 503 -> falls back to warm verified v2
      await writeFile(pFile, (await readFile(pFile, 'utf8')).replaceAll('vip agent', 'elite agent'), 'utf8')
      await signStore(dir, kp.privateKeyPem)
      await loadFiles()
      serveStalePrompt = true
      clock += 2000
      await raceResolver.expand({ id: 'pmpt_abc', version: '2', variables: { customer_name: 'Acme' } })
      await raceResolver.settled()
      const fallback = await raceResolver.expand({ id: 'pmpt_abc', version: '2', variables: { customer_name: 'Acme' } })
      assert.equal(fallback.instructions, 'You are a vip agent for Acme.')
      assert.ok(warnings.some((w) => /serving a stale copy/.test(w)))

      // clearCache() must drop expectedSha256ByResource so a fresh unsigned/re-signed store loads cleanly
      raceResolver.clearCache()
      serveStalePrompt = false
      const unsigned = createPromptResolver({ source: dir, onWarning: silent })
      await unsigned.expand({ id: 'pmpt_abc' })
      // Tamper prompt file while clearCache drops old pin on raceResolver
      await writeFile(pFile, (await readFile(pFile, 'utf8')).replaceAll('elite agent', 'cleared agent'), 'utf8')
      await signStore(dir, kp.privateKeyPem)
      await loadFiles()
      const afterClear = await raceResolver.expand({ id: 'pmpt_abc', version: '2', variables: { customer_name: 'Acme' } })
      assert.equal(afterClear.instructions, 'You are a cleared agent for Acme.')
    } finally {
      server.close()
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('sticky canary rollout and shadow {{var}} expand check', () => {
  test('stickyBucket is deterministic and distributes uniformly across keys', () => {
    const b1 = stickyBucket('pmpt_abc', 'tenant_42', 's1')
    const b2 = stickyBucket('pmpt_abc', 'tenant_42', 's1')
    assert.equal(b1, b2)
    assert.ok(b1 >= 0 && b1 < 100)

    let hits = 0
    for (let i = 0; i < 1000; i++) {
      if (stickyBucket('pmpt_abc', `user_${i}`) < 20) hits++
    }
    assert.ok(hits > 140 && hits < 260, `expected ~200/1000 canary hits at 20%, got ${hits}`)
  })

  test('selectRolloutVersion handles 0%, 100%, sticky partial rollout, and missing rolloutKey fallback', () => {
    const warnings = []
    assert.equal(
      selectRolloutVersion({ id: 'pmpt_abc', rollout: { stable: '2', canary: '3', percentage: 0 }, rolloutKey: 'u1', available: ['2', '3'] }).version,
      '2',
    )
    assert.equal(
      selectRolloutVersion({ id: 'pmpt_abc', rollout: { stable: '2', canary: '3', percentage: 100 }, rolloutKey: 'u1', available: ['2', '3'] }).version,
      '3',
    )
    const noKey = selectRolloutVersion({
      id: 'pmpt_abc',
      rollout: { stable: '2', canary: '3', percentage: 50 },
      available: ['2', '3'],
      onWarning: (m) => warnings.push(m),
    })
    assert.equal(noKey.version, '2')
    assert.equal(noKey.cohort, 'stable')
    assert.equal(warnings.length, 1)

    assert.throws(
      () => selectRolloutVersion({ id: 'pmpt_abc', rollout: { stable: '2', canary: '3', percentage: 120 }, available: ['2', '3'] }),
      RangeError,
    )
  })

  test('expand() applies sticky canary rollout without leaking non-enumerable metadata into payload', async () => {
    const prompts = createPromptResolver({
      source: FIXTURE_PROMPTS,
      rollout: { pmpt_abc: { stable: '2', canary: '3', percentage: 50, salt: 'exp1' } },
      onWarning: silent,
    })

    // Find one stable key and one canary key
    let stableKey = null
    let canaryKey = null
    for (let i = 0; i < 200 && (!stableKey || !canaryKey); i++) {
      const k = `acct_${i}`
      if (stickyBucket('pmpt_abc', k, 'exp1') < 50) canaryKey ??= k
      else stableKey ??= k
    }
    assert.ok(stableKey && canaryKey)

    const s1 = await prompts.expand({ id: 'pmpt_abc', rolloutKey: stableKey, variables: { customer_name: 'Acme', issue: 'refund' } })
    const s2 = await prompts.expand({ id: 'pmpt_abc', rolloutKey: stableKey, variables: { customer_name: 'Acme', issue: 'refund' } })
    assert.equal(s1.promptVersion, '2')
    assert.equal(s2.promptVersion, '2')
    assert.equal(s1.rolloutCohort, 'stable')

    const c1 = await prompts.expand({ id: 'pmpt_abc', rolloutKey: canaryKey, variables: { customer_name: 'Acme', issue: 'refund' } })
    assert.equal(c1.promptVersion, '3')
    assert.equal(c1.rolloutCohort, 'canary')

    // Explicit version overrides rollout
    const explicit = await prompts.expand({ id: 'pmpt_abc', version: '2', rolloutKey: canaryKey, variables: { customer_name: 'Acme' } })
    assert.equal(explicit.promptVersion, '2')
    assert.equal(explicit.rolloutCohort, 'explicit')

    // Payload serialization stays 100% OpenAI-clean
    assert.deepEqual(Object.keys({ ...c1 }), ['instructions', 'input', 'model'])
    assert.deepEqual(Object.keys(JSON.parse(JSON.stringify(c1))), ['instructions', 'input', 'model'])
  })

  test('shadow {{var}} expand check detects newly unresolved placeholders in candidate version without breaking primary', async () => {
    const warnings = []
    const reports = []
    const prompts = createPromptResolver({
      source: FIXTURE_PROMPTS,
      rollout: { pmpt_abc: { stable: '2', canary: '3', percentage: 0 } },
      onWarning: (m) => warnings.push(m),
      onShadowCheck: (r) => reports.push(r),
    })

    // v2 only needs customer_name; v3 adds {{issue}}
    const expanded = await prompts.expand({
      id: 'pmpt_abc',
      rolloutKey: 'u1',
      shadowCheck: true,
      variables: { customer_name: 'Acme' },
    })

    assert.equal(expanded.promptVersion, '2')
    assert.deepEqual(expanded.unresolved, [])
    assert.equal(expanded.shadowCheck.shadowVersion, '3')
    assert.deepEqual(expanded.shadowCheck.addedUnresolved, ['issue'])
    assert.equal(expanded.shadowCheck.regressed, true)
    assert.equal(expanded.shadowCheck.ok, false)
    assert.equal(reports.length, 1)
    assert.ok(warnings.some((w) => w.includes('issue')))
    assert.deepEqual(Object.keys({ ...expanded }), ['instructions', 'input', 'model'])

    // Providing all variables passes cleanly
    const clean = await prompts.shadowCheck({
      id: 'pmpt_abc',
      primaryVersion: '2',
      shadowVersion: '3',
      variables: { customer_name: 'Acme', issue: 'billing' },
    })
    assert.equal(clean.ok, true)
    assert.equal(clean.regressed, false)
    assert.deepEqual(clean.addedUnresolved, [])

    // Missing shadow version records error and warns without breaking primary expand
    const missingShadow = await prompts.expand({
      id: 'pmpt_abc',
      version: '2',
      shadowVersion: '99',
      variables: { customer_name: 'Acme' },
    })
    assert.equal(missingShadow.promptVersion, '2')
    assert.equal(missingShadow.shadowCheck.ok, false)
    assert.match(missingShadow.shadowCheck.error, /99/)

    // canary: null with shadowCheck: true must not warn 'Shadow version "null" not found'
    const nullWarnings = []
    const nullReports = []
    const nullCanary = createPromptResolver({
      source: FIXTURE_PROMPTS,
      rollout: { pmpt_abc: { stable: '2', canary: null, percentage: 50 } },
      onWarning: (m) => nullWarnings.push(m),
      onShadowCheck: (r) => nullReports.push(r),
    })
    const resNull = await nullCanary.expand({ id: 'pmpt_abc', shadowCheck: true, variables: { customer_name: 'Acme' } })
    assert.equal(resNull.promptVersion, '2')
    assert.equal(resNull.shadowCheck, null)
    assert.equal(nullReports.length, 0)
    assert.ok(!nullWarnings.some((w) => /"null"/.test(w)), nullWarnings.join('\n'))

    // resolver.shadowCheck() forwards rolloutKey and onShadowCheck
    const fwdReports = []
    const fwd = createPromptResolver({
      source: FIXTURE_PROMPTS,
      rollout: { pmpt_abc: { stable: '2', canary: '3', percentage: 100 } },
      onWarning: silent,
    })
    const fwdReport = await fwd.shadowCheck({
      id: 'pmpt_abc',
      shadowVersion: '2',
      rolloutKey: 'acct_1',
      variables: { customer_name: 'Acme', issue: 'refund' },
      onShadowCheck: (r) => fwdReports.push(r),
    })
    assert.equal(fwdReport.primaryVersion, '3')
    assert.equal(fwdReport.shadowVersion, '2')
    assert.equal(fwdReports.length, 1)
  })
})

describe('cross-provider Prompt IR compilers', () => {
  test('capture.mjs re-exports IR helpers and TARGETS includes all three providers', () => {
    assert.equal(IR_VERSION, 1)
    assert.deepEqual(TARGETS, ['anthropic', 'gemini-interactions', 'xai-responses'])
    assert.equal(captureMod.compilePromptIR, compilePromptIR)
    assert.equal(captureMod.toPromptIR, toPromptIR)
  })

  test('compileToAnthropic maps messages/tools cleanly and emits explicit lossy-field warnings', () => {
    const richOpenAI = {
      model: 'gpt-5.6-terra',
      instructions: 'Be concise.',
      input: [
        { role: 'developer', content: 'Always cite ticket IDs.' },
        { role: 'user', content: 'Help {{customer_name}}' },
        { role: 'tool', content: '{"status":"open"}' },
      ],
      temperature: 0.2,
      top_p: 0.9,
      tools: [
        { type: 'function', name: 'lookup', description: 'Lookup ticket', parameters: { type: 'object' }, strict: true },
        { type: 'web_search_preview' },
      ],
      tool_choice: 'required',
      parallel_tool_calls: false,
      text: { format: { type: 'json_schema', schema: { type: 'object' } } },
      reasoning: { effort: 'high' },
      store: true,
      previous_response_id: 'resp_123',
      metadata: { user_id: 'u_1', tenant: 'acme' },
      custom_vendor_flag: 123,
    }

    const res = compileToAnthropic(richOpenAI)
    assert.equal(res.target, 'anthropic')
    assert.equal(res.lossy, true)
    assert.equal(res.payload.system, 'Be concise.\n\nAlways cite ticket IDs.')
    assert.equal(res.payload.max_tokens, 4096)
    assert.deepEqual(res.payload.tools, [{ name: 'lookup', description: 'Lookup ticket', input_schema: { type: 'object' } }])
    assert.deepEqual(res.payload.tool_choice, { type: 'any', disable_parallel_tool_use: true })
    assert.deepEqual(res.payload.metadata, { user_id: 'u_1' })

    const codes = new Set(res.warnings.map((w) => w.code))
    for (const expected of [
      'MODEL_NOT_MAPPED',
      'SYSTEM_MESSAGE_FOLDED',
      'ROLE_DOWNGRADED',
      'DEFAULT_MAX_TOKENS_APPLIED',
      'BOTH_TEMPERATURE_AND_TOP_P',
      'TOOL_STRICT_DROPPED',
      'UNSUPPORTED_BUILTIN_TOOL',
      'RESPONSE_FORMAT_LOSSY',
      'REASONING_CONFIG_LOSSY',
      'STORE_FLAG_DROPPED',
      'STATEFUL_CHAIN_DROPPED',
      'METADATA_KEYS_DROPPED',
      'UNRESOLVED_PLACEHOLDERS',
      'UNKNOWN_FIELD_DROPPED',
    ]) {
      assert.ok(codes.has(expected), `expected warning ${expected}, got ${[...codes].join(', ')}`)
    }
  })

  test('compileToGeminiInteractions remaps assistant -> model, generation_config, and warns on lossy fields', () => {
    const res = compileToGeminiInteractions(
      {
        model: 'gpt-5.6-terra',
        instructions: 'System rules.',
        input: [
          { role: 'user', content: 'Hi' },
          { role: 'assistant', content: 'Hello!' },
        ],
        temperature: 0.3,
        max_output_tokens: 512,
        text: { format: { type: 'json_schema', schema: { type: 'object', properties: { ok: { type: 'boolean' } } } } },
        previous_response_id: 'resp_prev',
        store: true,
        metadata: { env: 'prod' },
        parallel_tool_calls: true,
      },
      { model: 'gemini-2.5-pro' },
    )

    assert.equal(res.target, 'gemini-interactions')
    assert.equal(res.payload.model, 'gemini-2.5-pro')
    assert.equal(res.payload.system_instruction, 'System rules.')
    assert.deepEqual(res.payload.input, [
      { role: 'user', content: 'Hi' },
      { role: 'model', content: 'Hello!' },
    ])
    assert.deepEqual(res.payload.generation_config, { temperature: 0.3, max_output_tokens: 512 })
    assert.deepEqual(res.payload.response_format, { type: 'object', properties: { ok: { type: 'boolean' } } })
    assert.equal(res.payload.previous_interaction_id, 'resp_prev')
    assert.equal(res.payload.store, true)

    const codes = new Set(res.warnings.map((w) => w.code))
    assert.ok(!codes.has('MODEL_NOT_MAPPED'), 'explicit target model suppresses MODEL_NOT_MAPPED')
    assert.ok(codes.has('CROSS_PROVIDER_STATE_ID'))
    assert.ok(codes.has('METADATA_DROPPED'))
    assert.ok(codes.has('PARALLEL_TOOL_CALLS_DROPPED'))
  })

  test('compileToXaiResponses preserves Responses structure, remaps web_search_preview, and flags lossy fields', () => {
    const res = compileToXaiResponses(
      {
        model: 'gpt-5.6-terra',
        instructions: 'Answer concisely.',
        input: [{ role: 'user', content: 'Status?' }],
        tools: [
          { type: 'web_search_preview' },
          { type: 'x_search' },
          { type: 'file_search' },
        ],
        reasoning: { effort: 'medium', summary: 'auto' },
        text: { format: { type: 'json_object' } },
      },
      { model: 'grok-4' },
    )

    assert.equal(res.target, 'xai-responses')
    assert.equal(res.payload.model, 'grok-4')
    assert.equal(res.payload.instructions, 'Answer concisely.')
    assert.deepEqual(res.payload.tools, [{ type: 'web_search' }, { type: 'x_search' }])
    assert.deepEqual(res.payload.reasoning, { effort: 'medium' })
    assert.deepEqual(res.payload.text, { format: { type: 'json_object' } })

    const codes = new Set(res.warnings.map((w) => w.code))
    assert.ok(codes.has('TOOL_TYPE_REMAPPED'))
    assert.ok(codes.has('UNSUPPORTED_BUILTIN_TOOL'))
    assert.ok(codes.has('REASONING_CONFIG_LOSSY'))
  })

  test('clean native-model compilation reports lossy: false and zero warnings', () => {
    const cleanPrompt = {
      instructions: 'Be helpful.',
      input: [{ role: 'user', content: 'Hello' }],
      max_output_tokens: 256,
    }
    for (const [target, model] of [
      ['anthropic', 'claude-sonnet-4-5'],
      ['gemini-interactions', 'gemini-2.5-flash'],
      ['xai-responses', 'grok-4'],
    ]) {
      const compiled = compilePromptIR(cleanPrompt, target, { model })
      assert.equal(compiled.lossy, false, `${target} warnings: ${JSON.stringify(compiled.warnings)}`)
      assert.deepEqual(compiled.warnings, [])
    }

    assert.throws(() => compilePromptIR(cleanPrompt, 'unknown-provider'), RangeError)
  })

  test('string input, array content parts, Chat Completions tool_choice/response_format, and info-only lossy semantics', () => {
    // String input becomes user turn
    const strIR = toPromptIR({ input: 'Hello {{name}}' })
    assert.deepEqual(strIR.messages, [{ role: 'user', content: 'Hello {{name}}' }])

    // Mixed text + image parts extract text and warn without [object Object]
    const mixed = {
      input: [
        {
          role: 'user',
          content: [
            { type: 'input_text', text: 'Look at ' },
            { type: 'text', text: 'this chart' },
            { type: 'input_image', image_url: 'https://example.com/chart.png' },
          ],
        },
      ],
      max_output_tokens: 100,
    }
    const mixedAnth = compileToAnthropic(mixed, { model: 'claude-sonnet-4-5' })
    assert.deepEqual(mixedAnth.payload.messages, [{ role: 'user', content: 'Look at this chart' }])
    assert.ok(mixedAnth.warnings.some((w) => w.code === 'CONTENT_PART_DROPPED'))
    assert.equal(mixedAnth.lossy, true)

    // Chat Completions tool_choice.function.name works in compileToAnthropic
    const tc = compileToAnthropic(
      {
        input: 'Call tool',
        max_output_tokens: 100,
        tool_choice: { type: 'function', function: { name: 'lookup_ticket' } },
      },
      { model: 'claude-sonnet-4-5' },
    )
    assert.deepEqual(tc.payload.tool_choice, { type: 'tool', name: 'lookup_ticket' })
    assert.equal(tc.lossy, false)

    // Info-only warnings (DEFAULT_MAX_TOKENS_APPLIED, PARALLEL_TOOL_CALLS_INFO) do not set lossy: true
    const infoOnly = compileToAnthropic(
      { input: 'Hi', parallel_tool_calls: true },
      { model: 'claude-sonnet-4-5' },
    )
    assert.ok(infoOnly.warnings.some((w) => w.code === 'DEFAULT_MAX_TOKENS_APPLIED' && w.severity === 'info'))
    assert.ok(infoOnly.warnings.some((w) => w.code === 'PARALLEL_TOOL_CALLS_INFO' && w.severity === 'info'))
    assert.equal(infoOnly.lossy, false)

    // Chat Completions response_format.json_schema.schema works in compileToGeminiInteractions
    const gemSchema = { type: 'object', properties: { answer: { type: 'string' } } }
    const gem = compileToGeminiInteractions(
      {
        input: 'Return JSON',
        response_format: { type: 'json_schema', json_schema: { name: 'Reply', schema: gemSchema } },
      },
      { model: 'gemini-helium' },
    )
    assert.deepEqual(gem.payload.response_format, gemSchema)
    assert.equal(gem.lossy, false)

    // xAI preserves string input cleanly with lossy: false
    const xai = compileToXaiResponses({ input: 'Ping', max_output_tokens: 64 }, { model: 'grok-4' })
    assert.deepEqual(xai.payload.input, [{ role: 'user', content: 'Ping' }])
    assert.equal(xai.lossy, false)
  })
})
