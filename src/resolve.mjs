/**
 * pmpt-eject — the resolver. This is the package main.
 *
 * Replaces OpenAI's managed `prompt: { id, version, variables }` object with a
 * store you own, while keeping the one thing that made the managed object worth
 * using: you can edit a prompt in a git repo (or any static host) and a running
 * process picks it up within `ttlMs`, with no redeploy.
 *
 *   const prompts = createPromptResolver({ source: 'https://raw.githubusercontent.com/me/app/main/prompts' })
 *   await client.responses.create(await prompts.expand({ id: 'pmpt_abc', version: '2', variables: { customer_name: 'Acme' } }))
 */

import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, timingSafeEqual, verify } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  INDEX_FILE,
  InvalidStoreError,
  PLACEHOLDER_RE,
  assertSafeResourcePath,
  highestVersion,
  resolveStorePath,
} from './capture.mjs'

export { SHUTDOWN_ISO, SHUTDOWN_LABEL, SOURCE_URL, daysUntilShutdown, countdownLine } from './deadline.mjs'
export { InvalidStoreError }

export const INDEX_SIG_FILE = 'index.json.sig'
export const INDEX_DSSE_PAYLOAD_TYPE = 'application/vnd.pmpt-eject.index+json'

/** The requested prompt id is not in the store. */
export class PromptNotFoundError extends Error {
  /** @param {{ id:string, available:string[], source:string }} info */
  constructor({ id, available, source }) {
    const body = available.length
      ? `Available ids: ${available.join(', ')}`
      : `The store at ${source} is empty — run \`pmpt-eject capture\` to rescue your prompts before they are deleted.`
    super(`Prompt "${id}" is not in the store at ${source}. ${body}`)
    this.name = 'PromptNotFoundError'
    this.code = 'PROMPT_NOT_FOUND'
    this.id = id
    this.available = available
    this.source = source
  }
}

/** The prompt exists but not at that version. */
export class PromptVersionNotFoundError extends Error {
  /** @param {{ id:string, version:string, available:string[], source:string }} info */
  constructor({ id, version, available, source }) {
    super(
      `Prompt "${id}" has no version "${version}". Available versions: ${available.length ? available.join(', ') : '(none captured)'}.`,
    )
    this.name = 'PromptVersionNotFoundError'
    this.code = 'PROMPT_VERSION_NOT_FOUND'
    this.id = id
    this.version = version
    this.available = available
    this.source = source
  }
}

/** The source could not be read and there is no cached copy to fall back on. */
export class SourceUnavailableError extends Error {
  constructor(message, { source, resource, status, cause } = {}) {
    super(message, { cause })
    this.name = 'SourceUnavailableError'
    this.code = 'SOURCE_UNAVAILABLE'
    this.source = source
    this.resource = resource
    this.status = status ?? null
  }
}

/** Ed25519 signature or SHA-256 integrity check failed for a prompt store resource. */
export class SignatureVerificationError extends Error {
  constructor(message, { source, resource, reason } = {}) {
    super(message)
    this.name = 'SignatureVerificationError'
    this.code = 'SIGNATURE_VERIFICATION_FAILED'
    this.source = source
    this.resource = resource
    this.reason = reason ?? message
  }
}

const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

function isKeyObject(input) {
  return Boolean(input) && typeof input === 'object' && !Buffer.isBuffer(input) && 'asymmetricKeyType' in input
}

function asEd25519PrivateKey(input) {
  const key = isKeyObject(input) ? input : createPrivateKey(input)
  if (key.type !== 'private' || key.asymmetricKeyType !== 'ed25519') {
    throw new TypeError(`Expected an Ed25519 private key, got ${key.type}/${key.asymmetricKeyType ?? 'unknown'}.`)
  }
  return key
}

function asEd25519PublicKey(input) {
  const key = isKeyObject(input)
    ? (input.type === 'private' ? createPublicKey(input) : input)
    : createPublicKey(input)
  if (key.type !== 'public' || key.asymmetricKeyType !== 'ed25519') {
    throw new TypeError(`Expected an Ed25519 public key, got ${key.type}/${key.asymmetricKeyType ?? 'unknown'}.`)
  }
  return key
}

function decodeStrictBase64(value) {
  if (typeof value !== 'string' || !value.length || value.length % 4 !== 0 || !BASE64_RE.test(value)) return null
  const decoded = Buffer.from(value, 'base64')
  return decoded.toString('base64') === value ? decoded : null
}

/** DSSE v1.0 Pre-Authentication Encoding. */
export function dssePae(payloadType, payloadBytes) {
  const typeBytes = Buffer.from(payloadType, 'utf8')
  const bodyBytes = Buffer.isBuffer(payloadBytes) ? payloadBytes : Buffer.from(payloadBytes, 'utf8')
  return Buffer.concat([
    Buffer.from(`DSSEv1 ${typeBytes.length} `, 'utf8'),
    typeBytes,
    Buffer.from(` ${bodyBytes.length} `, 'utf8'),
    bodyBytes,
  ])
}

/** Deterministic `sha256:<hex>` fingerprint of an Ed25519 key's SPKI DER bytes. */
export function ed25519KeyId(key) {
  const pub = asEd25519PublicKey(key)
  const der = pub.export({ type: 'spki', format: 'der' })
  return `sha256:${createHash('sha256').update(der).digest('hex')}`
}

/** Generate an Ed25519 PEM key pair using built-in `node:crypto`. */
export function generateSigningKeyPair() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  return {
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    keyId: ed25519KeyId(publicKey),
  }
}

/**
 * Sign raw `index.json` bytes into a DSSE v1.0 Ed25519 envelope.
 * @param {string|Buffer} rawIndex
 * @param {string|Buffer|import('node:crypto').KeyObject} privateKey
 * @param {{ keyId?: string, payloadType?: string }} [opts]
 */
export function signIndex(rawIndex, privateKey, opts = {}) {
  const keyObj = asEd25519PrivateKey(privateKey)
  const payloadType = opts.payloadType ?? INDEX_DSSE_PAYLOAD_TYPE
  const payloadBytes = Buffer.isBuffer(rawIndex) ? rawIndex : Buffer.from(rawIndex, 'utf8')
  const pae = dssePae(payloadType, payloadBytes)
  const sig = sign(null, pae, keyObj)
  return {
    payloadType,
    payload: payloadBytes.toString('base64'),
    signatures: [
      {
        keyid: opts.keyId ?? ed25519KeyId(keyObj),
        sig: sig.toString('base64'),
      },
    ],
  }
}

/**
 * Verify raw `index.json` bytes against a DSSE v1.0 Ed25519 envelope.
 * Checks both the Ed25519 PAE signature and exact byte equality with `rawIndex`.
 *
 * @param {string|Buffer} rawIndex
 * @param {any} envelope
 * @param {string|Buffer|import('node:crypto').KeyObject} publicKey
 * @param {{ expectedKeyId?: string, expectedPayloadType?: string }} [opts]
 * @returns {{ valid: boolean, keyId?: string, reason?: string }}
 */
export function verifyIndexSignature(rawIndex, envelope, publicKey, opts = {}) {
  const pubKey = asEd25519PublicKey(publicKey)
  const expectedType = opts.expectedPayloadType ?? INDEX_DSSE_PAYLOAD_TYPE
  if (!envelope || typeof envelope !== 'object') {
    return { valid: false, reason: 'Signature envelope must be a JSON object.' }
  }
  if (envelope.payloadType !== expectedType) {
    return { valid: false, reason: `Unexpected payloadType "${String(envelope.payloadType)}", expected "${expectedType}".` }
  }
  const payloadBytes = decodeStrictBase64(envelope.payload)
  if (!payloadBytes) {
    return { valid: false, reason: 'Signature envelope payload is not valid canonical base64.' }
  }
  const indexBytes = Buffer.isBuffer(rawIndex) ? rawIndex : Buffer.from(rawIndex, 'utf8')
  if (payloadBytes.length !== indexBytes.length || !timingSafeEqual(payloadBytes, indexBytes)) {
    return { valid: false, reason: 'index.json bytes do not match signed DSSE envelope payload.' }
  }
  if (!Array.isArray(envelope.signatures) || envelope.signatures.length === 0) {
    return { valid: false, reason: 'Signature envelope contains no signatures.' }
  }

  const pae = dssePae(envelope.payloadType, payloadBytes)
  let matchedKeyId = 0
  for (const entry of envelope.signatures) {
    if (!entry || typeof entry !== 'object') continue
    if (typeof entry.keyid !== 'string' || typeof entry.sig !== 'string') continue
    if (opts.expectedKeyId && entry.keyid !== opts.expectedKeyId) continue
    matchedKeyId++
    const sigBytes = decodeStrictBase64(entry.sig)
    if (!sigBytes || sigBytes.length !== 64) continue
    if (verify(null, pae, pubKey, sigBytes)) {
      return { valid: true, keyId: entry.keyid }
    }
  }
  if (opts.expectedKeyId && matchedKeyId === 0) {
    return { valid: false, reason: `No signature found for keyid "${opts.expectedKeyId}".` }
  }
  return { valid: false, reason: 'Ed25519 signature verification failed.' }
}

/**
 * Compute per-prompt SHA-256 hashes into `index.json` and write a signed DSSE
 * envelope to `index.json.sig` (or custom `signatureFile`).
 *
 * @param {string} dir prompt store directory
 * @param {string|Buffer|import('node:crypto').KeyObject} privateKey
 * @param {{ keyId?: string, signatureFile?: string }} [opts]
 */
export async function signStore(dir, privateKey, opts = {}) {
  const sigFile = opts.signatureFile ?? INDEX_SIG_FILE
  const indexPath = path.join(dir, INDEX_FILE)
  const index = JSON.parse(await readFile(indexPath, 'utf8'))
  if (!Array.isArray(index.prompts)) {
    throw new InvalidStoreError(`${INDEX_FILE} in ${dir} has no "prompts" array.`, { source: dir, resource: INDEX_FILE })
  }
  for (const meta of index.prompts) {
    if (!meta?.id) continue
    const file = meta.file ?? `${meta.id}.json`
    const filePath = resolveStorePath(dir, file, { source: dir })
    const promptBytes = await readFile(filePath)
    meta.sha256 = createHash('sha256').update(promptBytes).digest('hex')
  }
  const rawIndex = `${JSON.stringify(index, null, 2)}\n`
  await writeFile(indexPath, rawIndex, 'utf8')
  const envelope = signIndex(rawIndex, privateKey, { keyId: opts.keyId })
  const sigPath = resolveStorePath(dir, sigFile, { source: dir })
  await writeFile(sigPath, `${JSON.stringify(envelope, null, 2)}\n`, 'utf8')
  return { index, envelope, signatureFile: sigFile }
}

/**
 * Deterministic sticky rollout bucket in `[0, 100)` derived from SHA-256.
 * @param {string} id
 * @param {string} rolloutKey
 * @param {string} [salt]
 * @returns {number}
 */
export function stickyBucket(id, rolloutKey, salt = '') {
  const digest = createHash('sha256').update(`${salt}:${id}:${String(rolloutKey)}`).digest()
  return (digest.readUInt32BE(0) / 0x100000000) * 100
}

/**
 * Choose between `stable` and `canary` prompt versions deterministically for a
 * given `rolloutKey` and percentage in `[0, 100]`.
 *
 * @param {{ id:string, rollout:{ stable?:string|number, canary?:string|number, percentage:number, salt?:string }, rolloutKey?:string|number|null, available:string[], onWarning?:(msg:string)=>void }} params
 * @returns {{ version:string|null, cohort:'canary'|'stable', bucket:number|null }}
 */
export function selectRolloutVersion({ id, rollout, rolloutKey, available, onWarning }) {
  const pct = Number(rollout?.percentage)
  if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
    throw new RangeError(`Rollout percentage for "${id}" must be between 0 and 100, got ${rollout?.percentage}.`)
  }
  const stable = rollout.stable !== undefined && rollout.stable !== null ? String(rollout.stable) : highestVersion(available)
  const canary = rollout.canary !== undefined && rollout.canary !== null ? String(rollout.canary) : null
  const hasKey = rolloutKey !== undefined && rolloutKey !== null && String(rolloutKey).length > 0
  const bucket = hasKey ? stickyBucket(id, String(rolloutKey), rollout.salt ?? '') : null

  if (!canary || pct <= 0) {
    return { version: stable, cohort: 'stable', bucket }
  }
  if (pct >= 100) {
    return { version: canary, cohort: 'canary', bucket }
  }
  if (!hasKey) {
    onWarning?.(`rollout for "${id}" is active (${pct}%), but no rolloutKey was supplied; serving stable version "${stable}".`)
    return { version: stable, cohort: 'stable', bucket: null }
  }
  return bucket < pct
    ? { version: canary, cohort: 'canary', bucket }
    : { version: stable, cohort: 'stable', bucket }
}

const isRemote = (s) => /^https?:\/\//i.test(s)

/**
 * Substitute `{{name}}` placeholders. Unknown placeholders are left exactly as
 * they are and reported back to the caller.
 *
 * @param {string} text
 * @param {Record<string, any>} variables
 * @param {Set<string>} [unresolved] collected into, if given
 * @returns {string}
 */
export function substitute(text, variables = {}, unresolved) {
  if (typeof text !== 'string') return text
  return text.replace(PLACEHOLDER_RE, (match, name) => {
    if (Object.hasOwn(variables ?? {}, name)) {
      const v = variables[name]
      return v === null || v === undefined ? '' : String(v)
    }
    unresolved?.add(name)
    return match
  })
}

class Loader {
  /**
   * @param {{ source:string, fetchImpl?:typeof fetch, timeoutMs?:number }} opts
   */
  constructor({ source, fetchImpl = fetch, timeoutMs = 10_000 }) {
    this.rawSource = source
    this.fetchImpl = fetchImpl
    this.timeoutMs = timeoutMs
    this.remote = isRemote(source)
    if (this.remote) {
      this.base = new URL(source.endsWith('/') ? source : `${source}/`)
      this.label = this.base.href
    } else if (source.startsWith('file://')) {
      this.remote = false
      this.dir = fileURLToPath(source.endsWith('/') ? source : `${source}/`)
      this.label = this.dir
    } else {
      this.dir = path.resolve(source)
      this.label = this.dir
    }
  }

  /** @param {string} resource file name relative to the store root */
  async loadRaw(resource) {
    return this.remote ? this.#loadRemoteRaw(resource) : this.#loadLocalRaw(resource)
  }

  /** @param {string} resource file name relative to the store root */
  async load(resource) {
    const raw = await this.loadRaw(resource)
    return this.parseJson(raw, resource)
  }

  async #loadLocalRaw(resource) {
    const file = resolveStorePath(this.dir, resource, { source: this.label })
    try {
      return await readFile(file)
    } catch (cause) {
      if (cause.code === 'ENOENT') {
        throw new SourceUnavailableError(
          resource === INDEX_FILE
            ? `No prompt store at ${this.dir} (expected ${INDEX_FILE}). Run \`pmpt-eject capture --out ${this.dir}\` first.`
            : `Prompt file ${resource} is listed in ${INDEX_FILE} but missing from ${this.dir}.`,
          { source: this.label, resource, cause },
        )
      }
      throw new SourceUnavailableError(`Could not read ${file}: ${cause.message}`, {
        source: this.label,
        resource,
        cause,
      })
    }
  }

  async #loadRemoteRaw(resource) {
    assertSafeResourcePath(resource, this.label)
    const url = new URL(resource, this.base)
    let res
    try {
      res = await this.fetchImpl(url.href, { signal: AbortSignal.timeout(this.timeoutMs) })
    } catch (cause) {
      const why = cause?.name === 'TimeoutError' ? `timed out after ${this.timeoutMs}ms` : (cause?.message ?? String(cause))
      throw new SourceUnavailableError(`Could not fetch ${url.href}: ${why}`, {
        source: this.label,
        resource,
        cause,
      })
    }
    if (res.status === 429) {
      const retry = res.headers.get('retry-after')
      throw new SourceUnavailableError(
        `Rate limited (HTTP 429) fetching ${url.href}${retry ? ` — retry after ${retry}s` : ''}. Raise ttlMs to fetch less often.`,
        { source: this.label, resource, status: 429 },
      )
    }
    if (res.status === 404) {
      throw new SourceUnavailableError(
        resource === INDEX_FILE
          ? `No ${INDEX_FILE} at ${url.href} (HTTP 404). Point \`source\` at the directory that contains ${INDEX_FILE}.`
          : `Prompt file ${resource} is listed in ${INDEX_FILE} but returned HTTP 404 at ${url.href}.`,
        { source: this.label, resource, status: 404 },
      )
    }
    if (!res.ok) {
      throw new SourceUnavailableError(`HTTP ${res.status} fetching ${url.href}.`, {
        source: this.label,
        resource,
        status: res.status,
      })
    }
    return Buffer.from(await res.arrayBuffer())
  }

  parseJson(raw, resource) {
    try {
      const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : raw
      const json = JSON.parse(text)
      if (!json || typeof json !== 'object') throw new Error('not an object')
      return json
    } catch (cause) {
      throw new InvalidStoreError(`${resource} in ${this.label} is not valid JSON: ${cause.message}`, {
        source: this.label,
        resource,
      })
    }
  }
}

/**
 * @typedef {object} ResolverOptions
 * @property {string} source local directory or https URL serving index.json
 * @property {number} [ttlMs] how stale a cached copy may be before a background refresh (default 60000)
 * @property {(message:string, detail?:any)=>void} [onWarning] default: console.warn
 * @property {typeof fetch} [fetchImpl]
 * @property {()=>number} [now] injectable clock, for tests
 * @property {number} [timeoutMs] per-request timeout for remote sources (default 10000)
 * @property {number} [failureBackoffMs] backoff window after a failed background refresh (default min(ttlMs, 10000), or 1000 when ttlMs === 0)
 * @property {string|Buffer|import('node:crypto').KeyObject} [publicKey] optional Ed25519 public key to verify index.json against index.json.sig
 * @property {string} [signatureFile] detached DSSE signature filename (default: index.json.sig)
 * @property {string} [expectedKeyId] optional DSSE keyid restriction when publicKey is set
 * @property {Record<string, { stable?:string|number, canary?:string|number|null, percentage:number, salt?:string }>} [rollout] optional per-prompt sticky canary rollout policies
 * @property {(report:any)=>void} [onShadowCheck] optional callback receiving shadow {{var}} expand check reports
 */

/**
 * Create a resolver over a prompt store.
 * @param {ResolverOptions} options
 */
export function createPromptResolver(options = {}) {
  const {
    source,
    ttlMs = 60_000,
    onWarning = (msg) => console.warn(`[pmpt-eject] ${msg}`),
    fetchImpl,
    now = () => Date.now(),
    timeoutMs,
    failureBackoffMs: configuredBackoffMs,
    publicKey = null,
    signatureFile = INDEX_SIG_FILE,
    expectedKeyId,
    rollout: rolloutOverrides = null,
    onShadowCheck,
  } = options

  if (typeof source !== 'string' || !source.trim()) {
    throw new TypeError(
      'createPromptResolver({ source }) needs a source: a local directory containing index.json, or an https URL serving it.',
    )
  }
  if (!Number.isFinite(ttlMs) || ttlMs < 0) {
    throw new TypeError(`createPromptResolver({ ttlMs }) must be a non-negative number, got ${ttlMs}.`)
  }
  if (configuredBackoffMs !== undefined && (!Number.isFinite(configuredBackoffMs) || configuredBackoffMs < 0)) {
    throw new TypeError(`createPromptResolver({ failureBackoffMs }) must be a non-negative number, got ${configuredBackoffMs}.`)
  }
  const verifyPubKey = publicKey ? asEd25519PublicKey(publicKey) : null

  const loader = new Loader({ source, fetchImpl, timeoutMs })
  /** @type {Map<string, { value:any, rawSha256:string, fetchedAt:number, refreshing:Promise<any>|null, failedAt:number|null, lastError:Error|null }>} */
  const cache = new Map()
  /** @type {Map<string, string>} */
  const expectedSha256ByResource = new Map()
  const inflight = new Set()
  const failureBackoffMs = configuredBackoffMs ?? (ttlMs === 0 ? 1_000 : Math.min(ttlMs, 10_000))

  const fetchResource = async (resource) => {
    const raw = await loader.loadRaw(resource)
    const rawSha256 = createHash('sha256').update(raw).digest('hex')

    if (resource === INDEX_FILE && verifyPubKey) {
      let sigEnvelope
      try {
        sigEnvelope = await loader.load(signatureFile)
      } catch (err) {
        throw new SignatureVerificationError(
          `Could not load ${signatureFile} to verify ${INDEX_FILE}: ${err.message}`,
          { source: loader.label, resource: signatureFile, reason: err.message },
        )
      }
      const checked = verifyIndexSignature(raw, sigEnvelope, verifyPubKey, { expectedKeyId })
      if (!checked.valid) {
        throw new SignatureVerificationError(
          `${INDEX_FILE} in ${loader.label} failed Ed25519 signature verification: ${checked.reason}`,
          { source: loader.label, resource: INDEX_FILE, reason: checked.reason },
        )
      }
    }

    const expectedSha = expectedSha256ByResource.get(resource)
    if (expectedSha && rawSha256 !== expectedSha) {
      throw new SignatureVerificationError(
        `${resource} in ${loader.label} failed SHA-256 verification (expected ${expectedSha}, got ${rawSha256}).`,
        { source: loader.label, resource, reason: 'sha256 mismatch' },
      )
    }

    const value = loader.parseJson(raw, resource)
    if (resource === INDEX_FILE && Array.isArray(value.prompts)) {
      const previousExpected = new Map(expectedSha256ByResource)
      expectedSha256ByResource.clear()
      for (const meta of value.prompts) {
        if (meta?.id && typeof meta.sha256 === 'string' && meta.sha256) {
          const resName = meta.file ?? `${meta.id}.json`
          expectedSha256ByResource.set(resName, meta.sha256)
          const existing = cache.get(resName)
          if (existing && existing.rawSha256 !== meta.sha256 && previousExpected.get(resName) !== meta.sha256) {
            existing.failedAt = null
          }
        }
      }
    }

    cache.set(resource, { value, rawSha256, fetchedAt: now(), refreshing: null, failedAt: null, lastError: null })
    return value
  }

  const track = (p) => {
    inflight.add(p)
    p.finally(() => inflight.delete(p)).catch(() => {})
    return p
  }

  const inBackoff = (entry) => entry.failedAt !== null && now() - entry.failedAt < failureBackoffMs

  const startRefresh = (resource, entry) => {
    if (!entry.refreshing) {
      entry.refreshing = track(
        fetchResource(resource)
          .catch((err) => {
            const current = cache.get(resource) ?? entry
            current.failedAt = now()
            current.lastError = err
            current.refreshing = null
            onWarning(
              `serving a stale copy of ${resource} from ${loader.label}: ${err.message}`,
              err,
            )
            return current.value
          })
          .finally(() => {
            const current = cache.get(resource)
            if (current) current.refreshing = null
          }),
      )
    }
    return entry.refreshing
  }

  /**
   * Stale-while-revalidate: a fresh entry is returned as-is, a stale one is
   * returned immediately while a refresh runs in the background, and a refresh
   * that fails warns and keeps serving the stale copy rather than throwing.
   */
  const load = async (resource) => {
    const entry = cache.get(resource)
    if (!entry) return track(fetchResource(resource))

    const age = now() - entry.fetchedAt
    if (ttlMs > 0 && age < ttlMs) return entry.value

    if (inBackoff(entry)) return entry.value

    startRefresh(resource, entry)
    return entry.value
  }

  const loadIndex = async () => {
    const index = await load(INDEX_FILE)
    if (!Array.isArray(index.prompts)) {
      throw new InvalidStoreError(
        `${INDEX_FILE} in ${loader.label} has no "prompts" array — is this a pmpt-eject store?`,
        { source: loader.label, resource: INDEX_FILE },
      )
    }
    return index
  }

  const expandEntry = (entry, variables) => {
    const unresolved = new Set()
    /** @type {any} */
    const result = {}
    if (typeof entry.instructions === 'string') {
      result.instructions = substitute(entry.instructions, variables, unresolved)
    }
    result.input = (entry.messages ?? []).map((m) => ({
      role: m.role,
      content: substitute(m.content, variables, unresolved),
    }))
    if (typeof entry.model === 'string') result.model = entry.model
    return { result, unresolved: [...unresolved].sort() }
  }

  const runShadowCheck = ({ id, versions, primaryVersion, primaryUnresolved, shadowVersion, variables, callback }) => {
    const targetVersion = String(shadowVersion)
    const shadowEntry = versions[targetVersion]
    if (!shadowEntry) {
      const report = {
        promptId: id,
        primaryVersion,
        shadowVersion: targetVersion,
        primaryUnresolved,
        shadowUnresolved: [],
        addedUnresolved: [],
        removedUnresolved: [],
        ok: false,
        regressed: false,
        error: `Shadow version "${targetVersion}" not found for prompt "${id}".`,
      }
      onWarning(report.error, report)
      callback?.(report)
      return report
    }
    const shadowExpanded = expandEntry(shadowEntry, variables)
    const primarySet = new Set(primaryUnresolved)
    const shadowSet = new Set(shadowExpanded.unresolved)
    const addedUnresolved = shadowExpanded.unresolved.filter((v) => !primarySet.has(v))
    const removedUnresolved = primaryUnresolved.filter((v) => !shadowSet.has(v))
    const report = {
      promptId: id,
      primaryVersion,
      shadowVersion: targetVersion,
      primaryUnresolved,
      shadowUnresolved: shadowExpanded.unresolved,
      addedUnresolved,
      removedUnresolved,
      ok: shadowExpanded.unresolved.length === 0,
      regressed: addedUnresolved.length > 0,
      error: null,
    }
    if (report.regressed) {
      onWarning(
        `shadow expand check for ${id}@${targetVersion} found newly unresolved variable(s): ${addedUnresolved.join(', ')}`,
        report,
      )
    }
    callback?.(report)
    return report
  }

  const resolver = {
    source: loader.label,
    ttlMs,

    /** Ids currently in the store. */
    async ids() {
      const index = await loadIndex()
      return index.prompts.map((p) => p.id).filter(Boolean)
    },

    /** Every prompt with its captured versions. */
    async list() {
      const index = await loadIndex()
      const out = []
      for (const meta of index.prompts) {
        if (!meta?.id) continue
        let versions = []
        try {
          const body = await load(meta.file ?? `${meta.id}.json`)
          versions = Object.keys(body.versions ?? {})
        } catch (err) {
          onWarning(`could not read ${meta.file} for ${meta.id}: ${err.message}`, err)
        }
        out.push({ id: meta.id, name: meta.name ?? null, latest: meta.latest ?? highestVersion(versions), versions })
      }
      return out
    },

    /**
     * Expand a prompt into arguments for `client.responses.create()`.
     *
     * `unresolved`, `promptId`, `promptVersion`, `rolloutCohort`, `rolloutBucket`,
     * and `shadowCheck` are attached as non-enumerable properties, so spreading or
     * JSON-serialising the result sends only `instructions` / `input` / `model` to OpenAI.
     *
     * @param {{ id:string, version?:string|number, variables?:Record<string, any>, rolloutKey?:string|number, rollout?:{ stable?:string|number, canary:string|number, percentage:number, salt?:string }, shadowVersion?:string|number, shadowCheck?:boolean, onShadowCheck?:(report:any)=>void }} request
     * @returns {Promise<{ instructions?:string, input:Array<{role:string,content:string}>, model?:string }>}
     */
    async expand(request = {}) {
      const {
        id,
        version,
        variables = {},
        rolloutKey,
        rollout: requestRollout,
        shadowVersion,
        shadowCheck = false,
        onShadowCheck: requestShadowCallback,
      } = request
      if (typeof id !== 'string' || !id) {
        throw new TypeError('expand({ id }) needs a prompt id, e.g. { id: "pmpt_abc" }.')
      }
      if (variables !== null && (typeof variables !== 'object' || Array.isArray(variables))) {
        throw new TypeError('expand({ variables }) must be a plain object of placeholder values.')
      }

      const index = await loadIndex()
      const meta = index.prompts.find((p) => p?.id === id)
      if (!meta) {
        throw new PromptNotFoundError({
          id,
          available: index.prompts.map((p) => p?.id).filter(Boolean),
          source: loader.label,
        })
      }

      const resource = meta.file ?? `${meta.id}.json`
      if (typeof meta.sha256 === 'string' && meta.sha256) {
        expectedSha256ByResource.set(resource, meta.sha256)
      }
      let body = await load(resource)
      const cachedResource = cache.get(resource)
      if (typeof meta.sha256 === 'string' && meta.sha256 && cachedResource && cachedResource.rawSha256 !== meta.sha256) {
        // index.json refreshed ahead of this prompt file; reuse any in-flight refresh and fall back to warm cache on failure.
        if (cachedResource.refreshing || !inBackoff(cachedResource)) {
          body = await startRefresh(resource, cachedResource)
        }
      }

      const versions = body.versions ?? {}
      const available = Object.keys(versions)
      const activeRollout = requestRollout ?? rolloutOverrides?.[id] ?? meta.rollout ?? null

      let wanted
      let rolloutCohort = 'latest'
      let rolloutBucket = null
      if (version !== undefined && version !== null) {
        wanted = String(version)
        rolloutCohort = 'explicit'
      } else if (activeRollout) {
        const picked = selectRolloutVersion({
          id,
          rollout: activeRollout,
          rolloutKey,
          available,
          onWarning,
        })
        wanted = picked.version
        rolloutCohort = picked.cohort
        rolloutBucket = picked.bucket
      } else {
        wanted = highestVersion(available) ?? null
        rolloutCohort = 'latest'
      }

      if (wanted === null) {
        throw new PromptVersionNotFoundError({ id, version: '(latest)', available, source: loader.label })
      }
      const entry = versions[wanted]
      if (!entry) {
        throw new PromptVersionNotFoundError({ id, version: wanted, available, source: loader.label })
      }

      const { result, unresolved } = expandEntry(entry, variables)

      const shadowTarget =
        shadowVersion !== undefined && shadowVersion !== null
          ? String(shadowVersion)
          : shadowCheck && activeRollout?.canary != null && String(activeRollout.canary) !== wanted
            ? String(activeRollout.canary)
            : null

      const shadowReport = shadowTarget
        ? runShadowCheck({
            id,
            versions,
            primaryVersion: wanted,
            primaryUnresolved: unresolved,
            shadowVersion: shadowTarget,
            variables,
            callback: requestShadowCallback ?? onShadowCheck,
          })
        : null

      const hidden = (key, value) =>
        Object.defineProperty(result, key, { value, enumerable: false, writable: false, configurable: true })
      hidden('unresolved', unresolved)
      hidden('promptId', id)
      hidden('promptVersion', wanted)
      hidden('rolloutCohort', rolloutCohort)
      hidden('rolloutBucket', rolloutBucket)
      hidden('shadowCheck', shadowReport)
      return result
    },

    /**
     * Compare `{{var}}` placeholder resolution between two versions without
     * switching live traffic.
     *
     * @param {{ id:string, primaryVersion?:string|number, shadowVersion:string|number, variables?:Record<string, any>, rolloutKey?:string|number, onShadowCheck?:(report:any)=>void }} request
     */
    async shadowCheck(request = {}) {
      const {
        id,
        primaryVersion,
        shadowVersion,
        variables = {},
        rolloutKey,
        onShadowCheck: requestShadowCallback,
      } = request
      if (shadowVersion === undefined || shadowVersion === null) {
        throw new TypeError('shadowCheck({ shadowVersion }) requires a candidate version to check.')
      }
      const expanded = await resolver.expand({
        id,
        ...(primaryVersion !== undefined && primaryVersion !== null ? { version: primaryVersion } : {}),
        variables,
        ...(rolloutKey !== undefined ? { rolloutKey } : {}),
        shadowVersion,
        ...(requestShadowCallback !== undefined ? { onShadowCheck: requestShadowCallback } : {}),
      })
      return expanded.shadowCheck
    },

    /** Force a refresh of everything currently cached. Never throws. */
    async refresh() {
      const keys = [...cache.keys()]
      const refreshed = []
      for (const key of keys) {
        try {
          await fetchResource(key)
          refreshed.push(key)
        } catch (err) {
          const current = cache.get(key)
          if (current) {
            current.failedAt = now()
            current.lastError = err
          }
          onWarning(`refresh of ${key} failed: ${err.message}`, err)
        }
      }
      return refreshed
    },

    /** Await any background revalidation. Useful in tests and before exit. */
    async settled() {
      while (inflight.size) await Promise.allSettled([...inflight])
    },

    /** Drop everything cached. */
    clearCache() {
      cache.clear()
      expectedSha256ByResource.clear()
    },

    /** Inspect the cache — age per resource, and the last error if any. */
    cacheState() {
      const t = now()
      return [...cache.entries()].map(([resource, e]) => ({
        resource,
        ageMs: t - e.fetchedAt,
        stale: ttlMs === 0 || t - e.fetchedAt >= ttlMs,
        lastError: e.lastError ? e.lastError.message : null,
      }))
    },
  }

  return resolver
}

export default createPromptResolver
export { INDEX_FILE }
