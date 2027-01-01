<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/banner-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/banner-light.svg" />
  <img alt="pmpt-eject: Rescue OpenAI reusable prompts before v1/prompts shuts down. Keep hot-fixing them with no redeploy." src=".github/assets/banner-light.svg" width="100%" />
</picture>

<p align="center">
  <a href="https://www.npmjs.com/package/pmpt-eject"><picture><source media="(prefers-color-scheme: dark)" srcset=".github/assets/btn-1-dark.svg" /><source media="(prefers-color-scheme: light)" srcset=".github/assets/btn-1-light.svg" /><img alt="INSTALL / NPM" src=".github/assets/btn-1-light.svg" height="34" /></picture></a>
  <a href="https://github.com/Booyaka101/pmpt-eject/releases/tag/v1.2.0"><picture><source media="(prefers-color-scheme: dark)" srcset=".github/assets/btn-2-dark.svg" /><source media="(prefers-color-scheme: light)" srcset=".github/assets/btn-2-light.svg" /><img alt="RELEASE v1.2.0" src=".github/assets/btn-2-light.svg" height="34" /></picture></a>
  <a href="#resolver-api"><picture><source media="(prefers-color-scheme: dark)" srcset=".github/assets/btn-3-dark.svg" /><source media="(prefers-color-scheme: light)" srcset=".github/assets/btn-3-light.svg" /><img alt="RESOLVER API" src=".github/assets/btn-3-light.svg" height="34" /></picture></a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/pmpt-eject"><img alt="npm" src="https://img.shields.io/npm/v/pmpt-eject?style=flat-square&labelColor=181816&color=c24d2c" /></a>
  <a href="https://github.com/Booyaka101/pmpt-eject/actions/workflows/ci.yml"><img alt="ci" src="https://img.shields.io/github/actions/workflow/status/Booyaka101/pmpt-eject/ci.yml?style=flat-square&label=ci&labelColor=181816&color=1f6f4a" /></a>
  <a href="https://nodejs.org"><img alt="node" src="https://img.shields.io/badge/node-%3E%3D22.0.0-5c5a54?style=flat-square&labelColor=181816" /></a>
  <a href="https://www.npmjs.com/package/pmpt-eject?activeTab=dependencies"><img alt="dependencies" src="https://img.shields.io/badge/dependencies-0-1f6f4a?style=flat-square&labelColor=181816" /></a>
  <a href="LICENSE"><img alt="license" src="https://img.shields.io/badge/license-MIT-5c5a54?style=flat-square&labelColor=181816" /></a>
</p>

<p align="center">
  <a href="#quick-start">Quick Start</a>&nbsp;&middot;&nbsp;<a href="#pipeline">Pipeline</a>&nbsp;&middot;&nbsp;<a href="#migration-diff">Migration Diff</a>&nbsp;&middot;&nbsp;<a href="#telemetry">Telemetry</a>&nbsp;&middot;&nbsp;<a href="#reference">Reference</a>
</p>

> **OpenAI shut down `v1/prompts` on November 30, 2026.**
> Prompt objects are no longer served by OpenAI and there was **no export API**.
> For teams already running a local or Git-backed prompt store, `pmpt-eject` provides the
> runtime resolver, Ed25519 DSSE v1.0 signing and verification, sticky canary rollouts, shadow
> checks, and cross-provider Prompt IR compilers straight from a zero-dependency CLI.
>
> Run `npx pmpt-eject doctor` to check shutdown status and audit any remaining `pmpt_` references.

`pmpt-eject` lets you edit rescued prompts in production without a redeploy, sign and verify
the store locally, check candidate versions against live `{{var}}` sets, and compile prompts
to Anthropic Messages, Gemini Interactions, or xAI Responses payloads.
Zero runtime dependencies. Node 22+. MIT.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/demo-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/demo-light.svg" />
  <img alt="pmpt-eject scan terminal replay" src=".github/assets/demo-light.svg" width="100%" />
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/divider-light.svg" />
  <img alt="" src=".github/assets/divider-light.svg" width="100%" />
</picture>

## Quick Start

Install it as a dependency:

```bash
npm install pmpt-eject
```

Or run it without installing:

```bash
npx pmpt-eject doctor
```

Requires **Node 22 or newer** (it uses the global `WebSocket` that landed in Node 22).

### The whole job, in four commands

#### 1. `pmpt-eject doctor`: how bad is it?

```text
$ npx pmpt-eject doctor .

pmpt-eject doctor

deadline   November 30, 2026 - v1/prompts shuts down
remaining  116 days
announced  2026-06-03
source     https://developers.openai.com/api/docs/guides/prompting/migrate-from-prompt-object
           https://developers.openai.com/api/docs/deprecations

store      none at /home/me/app/prompts
           nothing has been rescued yet - run `pmpt-eject capture`

scan       /home/me/app
           218 file(s) scanned, 3 unique pmpt_ id(s) referenced
           0 CAPTURED, 3 STRANDED
           STRANDED pmpt_abc  src/support.ts:6
           STRANDED pmpt_def  src/notes.ts:3
           STRANDED pmpt_ghi789  workers/digest.py:3

verdict    NOT SAFE - 3 id(s) in your code would break on November 30, 2026.
           Next: `pmpt-eject capture` with those prompts open in your dashboard.
```

#### 2. `pmpt-eject capture`: get the content out

**Prerequisite:** start Chrome once with the DevTools port open, then sign in as you normally would.

```bash
# Windows
"C:\Program Files\Google\Chrome\Application\chrome.exe" --remote-debugging-port=9222
# macOS
open -a "Google Chrome" --args --remote-debugging-port=9222
# Linux
google-chrome --remote-debugging-port=9222
```

`pmpt-eject` does **not** drive your login, does **not** ask for a password, and does **not** store
any credential. It attaches to the tab you already have open and reads response bodies as they
arrive.

```text
$ npx pmpt-eject capture

116 days until v1/prompts shuts down (November 30, 2026).

attached to: Prompts - OpenAI API
  https://platform.openai.com/prompts

captured 7 prompts / 19 versions - keep clicking through your prompts list, Ctrl-C when done
```

Click into each prompt, and each version you care about: the content only crosses the wire when the
dashboard renders it. The counter moves as it lands. Ctrl-C writes `prompts/` and stops.

Nothing about an OpenAI endpoint path is hardcoded. Those routes are undocumented and change without
notice, so the filter is deliberately dumb: **any** response body that parses as JSON **and** whose
raw text contains `pmpt_` is inspected for prompts. When OpenAI reshuffles its internal API, this
keeps working.

#### 3. `pmpt-eject scan`: who is still stranded?

```text
$ npx pmpt-eject scan .

scanning /home/me/app
prompts store: /home/me/app/prompts (1 prompt(s), captured 2026-08-06T09:12:44.000Z)

CAPTURED  pmpt_abc (support-triage) 3 version(s)
          README.md:3:25
          src/support.ts:6:20
STRANDED  pmpt_def
          src/notes.ts:3:38
STRANDED  pmpt_ghi789
          README.md:3:70
          workers/digest.py:3:21

3 unique id(s) in 4 file(s): 1 captured, 2 stranded.
```

`node_modules`, `.git` and `dist` are skipped, as is your own `prompts/` store. Add `--strict` and it
exits **1** while anything is stranded; that is the CI gate:

```yaml
# .github/workflows/prompts.yml
name: prompts
on: [push, pull_request]
jobs:
  not-stranded:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
      - uses: actions/setup-node@v5
        with: { node-version: 22 }
      - run: npx pmpt-eject scan . --strict
```

#### 4. `createPromptResolver()`: keep hot-fixing after the shutdown

```js
import { createPromptResolver } from 'pmpt-eject'

const prompts = createPromptResolver({
  source: 'https://raw.githubusercontent.com/me/app/main/prompts',
  ttlMs: 60_000,
})

const args = await prompts.expand({ id: 'pmpt_abc', version: '2', variables: { customer_name: 'Acme' } })
await client.responses.create(args)
```

`expand()` returns exactly what `responses.create()` wants:

```js
{
  instructions: 'You are a support agent for Acme.',
  input: [ { role: 'user', content: 'Summarise the ticket.' } ],
  model: 'gpt-5.6-terra'
}
```

Because `source` is an https URL, editing `prompts/support-triage.pmpt_abc.json` on `main` changes
what your running process sends, within `ttlMs`, with no redeploy. That is the whole point.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/divider-light.svg" />
  <img alt="" src=".github/assets/divider-light.svg" width="100%" />
</picture>

## Pipeline

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/pipeline-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/pipeline-light.svg" />
  <img alt="pmpt-eject architecture pipeline" src=".github/assets/pipeline-light.svg" width="100%" />
</picture>

Since v1.1.0, `pmpt-eject` also includes zero-dependency store signing, canary rollout controls, and cross-provider prompt compilation:

- **Ed25519 DSSE v1.0 signing** (`dssePae`, `ed25519KeyId`, `generateSigningKeyPair`, `signIndex`, `verifyIndexSignature`, `signStore`, `SignatureVerificationError`) built on `node:crypto`. Passing `publicKey` to `createPromptResolver()` verifies `index.json` against `index.json.sig` with exact byte equality plus per-prompt `sha256` pinning, and retains the last verified copy if a background refresh serves tampered data.
- **Sticky canary rollout and shadow checks** (`stickyBucket`, `selectRolloutVersion`) with deterministic SHA-256 bucketing configured via `index.json` metadata, resolver options, or per-call `expand()`, plus non-blocking shadow `{{var}}` checks via `expand({ shadowVersion })`, `expand({ shadowCheck: true })`, and `resolver.shadowCheck()`. All rollout and shadow metadata stay non-enumerable.
- **Cross-provider Prompt IR compilers** (`pmpt-eject/ir`, re-exported from `src/capture.mjs`): `toPromptIR`, `compileToAnthropic`, `compileToGeminiInteractions`, `compileToXaiResponses`, and `compilePromptIR` emit structured lossy-field warnings for model pass-through, folded/downgraded roles, defaulted `max_tokens`, unsupported built-in tools, dropped fields, and unresolved placeholders.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/divider-light.svg" />
  <img alt="" src=".github/assets/divider-light.svg" width="100%" />
</picture>

## Migration Diff

```diff
- await client.responses.create({ prompt: { id: 'pmpt_abc', version: '2', variables: { customer_name: 'Acme' } } })
+ const prompts = createPromptResolver({ source: 'https://raw.githubusercontent.com/me/app/main/prompts' })
+ await client.responses.create(await prompts.expand({ id: 'pmpt_abc', version: '2', variables: { customer_name: 'Acme' } }))
```

And the exact verbatim calls:

**Before** (stopped working on 2026-11-30):
```js
await client.responses.create({ prompt: { id: 'pmpt_abc', version: '2', variables: { customer_name: 'Acme' } } })
```

**After:**
```js
const prompts = createPromptResolver({ source: 'https://raw.githubusercontent.com/me/app/main/prompts' })
await client.responses.create(await prompts.expand({ id: 'pmpt_abc', version: '2', variables: { customer_name: 'Acme' } }))
```

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/divider-light.svg" />
  <img alt="" src=".github/assets/divider-light.svg" width="100%" />
</picture>

## Telemetry

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/metrics-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/metrics-light.svg" />
  <img alt="pmpt-eject measured telemetry" src=".github/assets/metrics-light.svg" width="100%" />
</picture>

129 offline tests across 32 suites (`npm test`, ~2.6 s on Node 24 on Windows) run against two **real recorded CDP transcripts** in `test/fixtures/transcripts/`, captured from an actual Chrome over an actual DevTools WebSocket, including bodies Chrome really did base64-encode. Nothing in the suite mocks the protocol.

```bash
npm test
node examples/expand.mjs   # the worked example above, printing the real output
node examples/hotfix.mjs   # a prompt edited mid-run, reaching a live process
```

The runnable examples live in the repo and are not shipped in the npm tarball.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/divider-light.svg" />
  <img alt="" src=".github/assets/divider-light.svg" width="100%" />
</picture>

## Reference

<details>
<summary><strong>Why this exists</strong></summary>

Three facts, all from OpenAI:

| Fact | Source |
| --- | --- |
| "v1/prompts is scheduled to shut down on November 30, 2026." | [migrate-from-prompt-object](https://developers.openai.com/api/docs/guides/prompting/migrate-from-prompt-object) |
| Announced 2026-06-03. The recommended replacement is "move reusable prompt content into your application code", with no export tool, unlike Agent Builder (-> Agents SDK) and Evals (-> Promptfoo), which were deprecated the same day with named successors. | [deprecations](https://developers.openai.com/api/docs/deprecations) |
| Prompt objects "cannot be created, retrieved or modified with an API key". The request for a list endpoint was closed unbuilt on 2026-06-25: "While we can't promise implementation or provide a timeline..." | [community thread 1360728](https://community.openai.com/t/api-to-fetch-prompt-list-from-openai/1360728) |

So there is no read path. Your prompt text exists in exactly one place you do not control, and it
has a deletion date. The only thing that *can* read it is the browser session that renders the
dashboard, which is precisely what `pmpt-eject capture` attaches to.

And the reason people are upset is not archival, it is operations:

> "I have a lot of web apps based on prompt objects, is super convenient cause I can make small
> fixes to the prompt without redeploying, and also rollback to previous versions."
> (IAmJackHarper, 2026-06-04)

> "the main advantage of stored prompts is application independent, rapid prompt development,
> model optimizations and hotfixing"
> (wswag, 2026-06-04)

Moving prompts "into your application code" takes that away. `createPromptResolver()` gives it back:
point it at a directory in a git repo, and an edit pushed to `main` reaches a running process inside
`ttlMs` with no restart, no redeploy, and no vendor.

</details>

<a id="resolver-api"></a>
<details open>
<summary><strong>The resolver, in detail</strong></summary>

```js
import { createPromptResolver } from 'pmpt-eject'

const prompts = createPromptResolver({
  source: './prompts',   // a local directory, OR an https URL serving index.json
  ttlMs: 60_000,         // how stale a cached copy may be before revalidating (default 60s)
})

const args = await prompts.expand({ id: 'pmpt_abc', version: '2', variables: { customer_name: 'Acme' } })
```

| Option | Default | Meaning |
| --- | --- | --- |
| `source` | *(required)* | Local directory path, `file://` URL, or `http(s)://` base URL that serves `index.json` |
| `ttlMs` | `60000` | Age at which a cached copy is revalidated. `0` revalidates on every call. |
| `onWarning` | `console.warn` | Called when a stale copy is served, or a prompt file cannot be read |
| `timeoutMs` | `10000` | Per-request timeout for remote sources |
| `failureBackoffMs` | `min(ttlMs, 10000)` or `1000` at `ttlMs: 0` | Backoff window after a failed background refresh |
| `fetchImpl` | global `fetch` | Inject your own (proxies, retries, instrumentation) |
| `now` | `Date.now` | Injectable clock, for tests |
| `publicKey` | *(optional)* | Ed25519 public key to verify `index.json` against `index.json.sig` (DSSE v1.0) |
| `signatureFile` | `'index.json.sig'` | Detached DSSE signature filename |
| `expectedKeyId` | *(optional)* | Restrict verification to a specific DSSE `keyid` |
| `rollout` | *(optional)* | Per-prompt sticky canary rollout policies (`stable`, `canary`, `percentage`, `salt`) |
| `onShadowCheck` | *(optional)* | Callback receiving shadow `{{var}}` expand check reports |

**Methods**

| Method | Returns |
| --- | --- |
| `expand({ id, version?, variables? })` | `{ instructions?, input, model? }`, spread straight into `responses.create()` |
| `list()` | `[{ id, name, latest, versions }]` |
| `ids()` | `['pmpt_abc', ...]` |
| `refresh()` | Force-revalidate everything cached. Never throws. |
| `settled()` | Await any in-flight background revalidation |
| `cacheState()` | `[{ resource, ageMs, stale, lastError }]` |
| `clearCache()` | Drop everything cached |
| `shadowCheck(...)` | Non-blocking shadow `{{var}}` expand check against a candidate version |

**Subpath exports (`package.json`)**

`pmpt-eject` (resolve), `pmpt-eject/capture`, `pmpt-eject/ir`, `pmpt-eject/scan`, `pmpt-eject/cdp`, `pmpt-eject/deadline`.

**Version resolution.** Omit `version` and you get the highest numeric version. `version: 2` and
`version: '2'` are the same thing.

**Placeholders.** `{{name}}` and `{{ name }}` are both substituted from `variables`. An **unknown**
placeholder is left exactly as it is (a half-rendered prompt is easier to debug than a silently
blanked one) and is reported:

```js
const args = await prompts.expand({ id: 'pmpt_abc', version: '3', variables: { customer_name: 'Acme' } })
args.instructions        // 'You are a support agent for Acme. Escalate anything about {{issue}}.'
args.unresolved          // ['issue']
```

`unresolved`, `promptId` and `promptVersion` are **non-enumerable**, so `{ ...args }` and
`JSON.stringify(args)` still contain only `instructions`, `input` and `model`. Nothing extra ever
reaches OpenAI.

**Stale-while-revalidate.** A fresh cache is served with no network call. A stale cache is served
*immediately* while a refresh runs in the background: `expand()` never blocks on the network after
the first call. If that refresh fails, the stale copy keeps being served and `onWarning` fires; it
never throws, and it backs off instead of hammering a source that is down.

</details>

<details>
<summary><strong>CLI flags and exit codes</strong></summary>

```text
pmpt-eject capture [options]                    rescue prompts from a logged-in Chrome
pmpt-eject scan [dir] [options]                 find pmpt_ ids in your code, flag unrescued ones
pmpt-eject doctor [dir] [options]               shutdown status + store and scan summary
pmpt-eject sign [dir] [options]                 pin sha256 hashes and sign index.json (DSSE v1.0)
pmpt-eject verify [dir] [options]               verify index.json.sig and pinned prompt sha256s
pmpt-eject compile <id> --to <target> [options] compile a prompt to another provider payload
pmpt-eject shadow <id> --shadow <v> [options]   compare {{var}} resolution against a candidate version
pmpt-eject --help | --version
```

| Command | Flag | Meaning |
| --- | --- | --- |
| `capture` | `--port <n>` | DevTools port (default `9222`) |
| `capture` | `--out <dir>` | Store directory (default `prompts`) |
| `capture` | `--match <str>` | Tab URL substring to attach to (default `platform.openai.com`) |
| `capture` | `--target <n>` | Pick tab `n` (non-negative integer) when several match |
| `capture` | `--record <file>` | Also write the raw CDP transcript to `<file>` (jsonl) |
| `scan` | `--strict` | Exit `1` if any id is `STRANDED` (CI gate) |
| `scan` | `--prompts <dir>` | Store to check against (default `<dir>/prompts`) |
| `scan` | `--json` | Machine-readable output |
| `doctor` | `--prompts <dir>` | Store to check against (default `<dir>/prompts`) |
| `sign` | `--key <pem>` | Ed25519 private key PEM path |
| `sign` | `--keygen <prefix>` | Generate `<prefix>.key.pem` and `<prefix>.pub.pem`, then sign |
| `sign` | `--key-id <id>` | Override the DSSE `keyid` written to `index.json.sig` |
| `verify` | `--pubkey <pem>` | Ed25519 public key PEM path (required) |
| `verify` | `--expected-key-id <id>` | Require a matching DSSE `keyid` |
| `verify` | `--json` | Machine-readable output |
| `compile` | `--to <target>` | `anthropic`, `gemini-interactions`, or `xai-responses` (required) |
| `compile` | `--prompts <dir>` | Store directory (default `prompts`) |
| `compile` | `--version <v>` | Prompt version (default latest) |
| `compile` | `--var <k=v>` | Substitute placeholder value (repeatable) |
| `compile` | `--model <m>` | Target provider model override |
| `compile` | `--strict` | Exit `1` if compilation produces lossy warnings (`severity !== "info"`) |
| `shadow` | `--shadow <v>` | Candidate version to compare against (required) |
| `shadow` | `--prompts <dir>` | Store directory (default `prompts`) |
| `shadow` | `--primary <v>` | Primary version (default latest) |
| `shadow` | `--var <k=v>` | Substitute placeholder value (repeatable) |
| `shadow` | `--json` | Machine-readable output |

```bash
# Sign a rescued store with a fresh Ed25519 key pair, then verify it
npx pmpt-eject sign ./prompts --keygen ./keys/prompts
npx pmpt-eject verify ./prompts --pubkey ./keys/prompts.pub.pem

# Compile a stored prompt to Gemini Interactions JSON
npx pmpt-eject compile pmpt_abc --prompts ./prompts --to gemini-interactions --model gemini-helium

# Shadow-check candidate version 3 against primary version 2
npx pmpt-eject shadow pmpt_abc --prompts ./prompts --primary 2 --shadow 3 --var customer_name=Acme
```

Exit codes: **0** ok &middot; **1** gate failed (`scan --strict`, `verify` mismatch, `compile --strict` lossy warnings, or `shadow` failure) &middot; **2** usage or environment error.

</details>

<details>
<summary><strong>On-disk format</strong></summary>

Human-readable, diffable, 2-space JSON. Commit it.

```text
prompts/
  index.json
  support-triage.pmpt_abc.json
```

`index.json`:

```json
{
  "schemaVersion": 1,
  "capturedAt": "2026-08-06T09:12:44.000Z",
  "prompts": [
    {
      "id": "pmpt_abc",
      "name": "support-triage",
      "file": "support-triage.pmpt_abc.json",
      "latest": "3"
    }
  ]
}
```

`support-triage.pmpt_abc.json`:

```json
{
  "id": "pmpt_abc",
  "name": "support-triage",
  "versions": {
    "2": {
      "instructions": "You are a support agent for {{customer_name}}.",
      "messages": [
        { "role": "user", "content": "Summarise the ticket." }
      ],
      "model": "gpt-5.6-terra",
      "variables": ["customer_name"],
      "capturedAt": "2026-08-06T09:12:44.000Z"
    }
  }
}
```

Editing this file *is* the hot-fix. Push it, and every process pointed at the repo picks it up within
its `ttlMs`.

</details>

<details>
<summary><strong>When things go wrong</strong></summary>

`pmpt-eject` never hands you a stack trace for a situation it anticipated.

| Situation | What happens |
| --- | --- |
| Chrome not listening on 9222 | One-line fix instruction with the exact command for your OS, exit **2** |
| No `platform.openai.com` tab | Says so and tells you what to open, exit **2** |
| Several matching tabs | Lists them and asks; use `--target <n>` in a non-interactive shell |
| Chrome returns a base64 body | Decoded transparently |
| The same version captured twice, identically | Merged, no-op |
| The same version captured twice, **differently** | The copy on disk is **never** clobbered; the new body goes to `<name>.<id>.conflict.json` and you get a warning |
| Unknown id at resolve time | `PromptNotFoundError`, naming every id that *is* present |
| Unknown version | `PromptVersionNotFoundError`, listing the versions that exist |
| Remote source down, cache warm | Stale copy served, `onWarning` fires, **never throws** |
| Remote source down, cache cold | `SourceUnavailableError` naming the URL and the reason |
| HTTP 429 from the source | `SourceUnavailableError` that says *rate limited*, with `retry-after` if the server sent one |
| Empty `prompts/` | "run `pmpt-eject capture`", not a crash |
| Store is not valid JSON | `InvalidStoreError` naming the file |
| Signature verification fails | `SignatureVerificationError`; warm cache retains last verified copy |

Exit codes: **0** ok &middot; **1** gate failed (`scan --strict` found stranded ids) &middot; **2** usage or environment error.

</details>

<details>
<summary><strong>Limitations</strong></summary>

- **`capture` needs a browser that can actually load the dashboard.** It reads what your Chrome
  receives; it cannot reach anything your Chrome cannot. If `platform.openai.com` does not load for
  you (region block, corporate proxy), neither will this.
- **`capture` only sees what the dashboard fetches.** Open each prompt, and each version you want.
  A prompt you never click is a prompt that never crosses the wire. `scan` exists to tell you which
  ones you missed.
- **`capture` stopped working on 2026-11-30**, when OpenAI shut down `v1/prompts`.
  **The resolver, signing, IR compilers, and shadow checks do not**: they read a store you own,
  on disk or over plain HTTPS, and keep working indefinitely.
- **No writing back to OpenAI.** There is no API for it, and after the shutdown there is no target.
- **No source rewriting.** `scan` tells you where every `pmpt_` id is; changing those call sites is
  your call, not a codemod's.
- **Chrome/Chromium only**: it speaks the DevTools Protocol. Firefox and Safari do not.
- **`variables` are captured best-effort.** Declared variables are read from the payload and unioned
  with every `{{placeholder}}` actually used in the text, so the list is a superset, not a contract.

</details>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/divider-light.svg" />
  <img alt="" src=".github/assets/divider-light.svg" width="100%" />
</picture>

## License

[MIT](LICENSE) &copy; 2026-2027 Christo Bosch (Booyaka101)
