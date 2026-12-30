# slicc-browsers

![Eight felt browser windows pinned like butterflies in a specimen drawer](https://raw.githubusercontent.com/ai-ecoverse/slicc-browsers/main/docs/hero.webp)

SLICC drives Chromium over the Chrome DevTools Protocol (CDP). Go, Rust and npm share the catalog, conformance vectors and schemas at one version.

| who | uses it for |
| --- | --- |
| [slicc-cli](https://github.com/ai-ecoverse/slicc-cli) (Go) | `slicc browsers`, `slicc launch`, and its CDP relay's guard |
| [slicc-cdp](https://github.com/ai-ecoverse/slicc-cdp) (Rust, also `wasm32-wasip1`) | `playwright-cli list` and `open`, and its guard |
| [slicc-agent](https://github.com/ai-ecoverse/slicc-agent) | refusing protected origins in its browser tools |
| [slicc-bios](https://github.com/ai-ecoverse/slicc-bios), [slicc-extension](https://github.com/ai-ecoverse/slicc-extension) | CDP guard conformance |

## What's inside

| file | what it is |
| --- | --- |
| [`catalog.json`](catalog.json) | known Chromium browsers and Electron apps, with [discovery, ranking and launch rules](#the-catalog) |
| [`corpus/`](corpus), `corpus.json` | discovery fixtures: fake machines and their expected browser rankings |
| [`protected.json`](protected.json), [`protected.mjs`](protected.mjs) | protected-origin test vectors and the engine-backed JavaScript matcher |
| [`guard-vectors.json`](guard-vectors.json) | the CDP scenarios every guard must pass |
| [`debugger-stage1.json`](debugger-stage1.json) | shared Stage 1 debugger conformance data |
| [`guard-runner.mjs`](guard-runner.mjs), [`guard-driver.mjs`](guard-driver.mjs), [`fixture-server.mjs`](fixture-server.mjs) | reference guard runner, helpers and test server |
| [`schema/`](schema) | JSON Schema (2020-12) for each file above, and for the `--json` output of `slicc browsers` and `playwright-cli list` |

## Install

### Go

```sh
go get github.com/ai-ecoverse/slicc-browsers
```

```go
import sliccbrowsers "github.com/ai-ecoverse/slicc-browsers"

c := sliccbrowsers.Default()
chrome, ok := c.Browser("chrome")
rank := c.Priority("chrome")
```

`Default()` caches the embedded catalog and panics on a parse error; `Load()` returns the error and `Parse(b)` accepts other bytes.
- `Corpus()`, `Protected()`, `Guard()` and `DebuggerStage1()` return the vectors as typed structs.
- `CatalogJSON()`, `CorpusJSON()`, `ProtectedJSON()`, `GuardVectorsJSON()`, `DebuggerStage1JSON()` and the `…SchemaJSON()` functions return the raw files.

### Rust

```toml
[dependencies]
slicc-browsers = { version = "1", features = ["serde"] }

[dev-dependencies]
slicc-browsers = { version = "1", features = ["corpus"] }
```

| feature | adds |
| --- | --- |
| none | `CATALOG` and the schemas as `&str` constants, with no dependencies |
| `serde` | typed `Catalog`, `catalog()`, `Catalog::browser` and `Catalog::priority` |
| `corpus` | the vectors (`CORPUS`, `PROTECTED`, `GUARD_VECTORS`, `DEBUGGER_STAGE1`) and the modules `corpus`, `protected`, `guard` and `debugger_stage1`, for tests |

Every feature builds for `wasm32-wasip1`.

### npm

```sh
npm install @ai-ecoverse/slicc-browsers
```

| export | what it is |
| --- | --- |
| `.`, `./catalog.json`, `./corpus.json`, `./protected.json`, `./guard-vectors.json`, `./debugger-stage1.json` | the data |
| `./schema/<name>.schema.json` | the schemas |
| `./protected.mjs` | protected-origin matcher |
| `./classifier` | `classifierSource(rules?, extraOrigins?)`: standalone expression yielding synchronous `classify(url)` |
| `./seven.mjs` | `isSevenLabel(seven, label)`: whether a `sliccy.ai` host label can be a seven instance |
| `./guard-runner`, `./guard-driver.mjs` | the guard vector runner and its helpers |
| `./fixture`, `./fixture-client` | the test server and a client for a remote one |

Only `./fixture` needs Node and `ws`. MV3 pages using wasm need `'wasm-unsafe-eval'`. Use `./protected-js.mjs` or `./engine-js` where CSP forbids WebAssembly. Inject before page scripts to capture the original built-ins.

## Engine

The engine classifies origins, targets, cookie domains, storage keys and HAR URLs. Rust: `slicc_browsers::engine::Engine::embedded()?` (feature `engine`). JS: `engine` or async `loadEngine` from `@ai-ecoverse/slicc-browsers/engine`. Go: `engine.Default()` in `github.com/ai-ecoverse/slicc-browsers/engine`. JS and Go share import-free wasm (≤1 MiB); macOS Go uses wazero’s interpreter by default. Incompatible requests or answers require a new ABI (currently 1). Treat errors as refusals. For checked extra origins use Rust’s `try_with_extra_origins` or Go’s `NewChecked`. `refusal(key)` errors on unknown keys. `sourceEvidence` assesses source records; a proof's `sourceEvidence` items can replace only missing response facts.

Command admission enforces the catalog’s `commandScope` on ordinary pages too. An inheriting document’s origin is its default execution context’s `contextOrigin`.

## The catalog

The catalog orders Chromium browsers and channels, lists Electron bundle IDs and debugging restrictions, and defines profile locations, process discovery, endpoint merging and seven's launch preferences. Ranking puts running seven tabs first, then other running endpoints, installed Chrome, other Chromium browsers, Electron apps and finally SLICC six's profile. Chromium versions below 116 are excluded. See [protected origins](#protected-origins) for access rules.

Use named fields (Go) or `..Default::default()` (Rust) for catalog and vector types. Schema 1 only adds fields; other changes require schema 2 and a major release. slicc-cli picks up catalog changes by bumping its dependency.

## Discovery

Discovery ranks endpoints from known profiles’ `DevToolsActivePort` files, `--cdp` URLs, port probes and the process list, plus launchable installed browsers. Output follows [`schema/browsers.schema.json`](schema/browsers.schema.json). Seven tabs expose only their origin, never a path, query or title.

`discovery.process` and `process-*` cases cover other programs’ `--remote-debugging-port` browsers.

### SLICC six's profiles

SLICC six launches Chrome in its own profile (`profiles.six` lists the roots per OS). Discovery marks these endpoints `six: true` and selects them **only on explicit request**.

## The corpus

`corpus/<case>/` models a machine: home, `DevToolsActivePort` files, `/json/version` and `/json/list` replies, process list, `--cdp` URLs and installed browsers. `expected.json` gives the ranking. Skip a case if the program lacks a capability listed in its `needs` in `case.json`.

For each case, write its files into a temporary home, point discovery at it and the case's environment only, fake the process list, HTTP and TCP, and compare with `expected.json`.

Go and Rust helpers:

```go
cases, _ := sliccbrowsers.Corpus()
for _, c := range cases {
    if !c.Runs(runtime.GOOS, sliccbrowsers.NeedFlag, sliccbrowsers.NeedProcess) {
        continue
    }
    l := sliccbrowsers.Layout{OS: runtime.GOOS, Home: t.TempDir(), Getenv: func(k string) string { return c.Input.Env[k] }}
    // write c.Files(l); fake c.PSOutput(l, os.Getpid()); use c.Transport() and c.DialContext;
    // compare with c.ExpectedJSON(l)
}
```

```rust
use slicc_browsers::corpus::{corpus, Layout, NEED_PROCESS, NEED_PROFILES};

let cat = slicc_browsers::catalog();
for case in corpus().cases {
    if !case.runs(os, &[NEED_PROFILES, NEED_PROCESS]) {
        continue;
    }
    let env = |k: &str| case.input.env.get(k).cloned();
    let layout = Layout { os, home, env: &env, catalog: &cat };
    // write case.files(&layout); fake case.ps_output(…); answer with case.http_get(…);
    // compare with case.expected(&layout)
}
```

slicc-cli's `test/integration/corpus_test.go` is a complete harness.

## Protected origins

Never navigate to, open, attach to, or read cookies or storage of:
- **seven and the vault**: `sliccy.ai` hosts one label deep, bar a few listed ones, over HTTP(S) or WS(S), any port; apex-domain cookies too, not apex or deeper pages. Unprotected pages there read and write them via `document.cookie` and `cookieStore`; CDP filtering is defence in depth; SLICC's cookies are host-only;
- **the browser's own privileged pages**: `chrome://` and other Chromium browsers' equivalents, `devtools://`, `chrome-extension://`, `file://` and Chrome's UI targets, bar the new tab page;
- **a program's extra seven origins**.

Each target uses its own URL and origin, even if inherited. Unknown or opaque origins alone are ordinary, so protected pages’ opaque `srcdoc`, `data:` frames and `data:` workers are readable; unparseable URLs are protected. Protected or unparseable failures and failed inherited-origin reads seal content, not listing, attach or navigation. Error trees keep root and loader IDs, Chrome’s error URL and opaque origin, and only the failed origin. `verifyErrorRoot(targetId, frame, expected)` checks the guard’s own `{targetId, frameId, loaderId, failedUrl}` record. It proves only the root, not descendants or a history unlock; verify again after every commit. Locks allow stock subscriptions and emulation writes, not content or replay. Verified error pages honor offline mode, throttling and ordinary routes; protected Fetch pauses stay private. Failed URL metadata and Page/Network events keep only origins. On failed origin reads, dialogs dismiss without text; Network hides headers and bodies.

Guards withhold protected frames, not their ordinary page. Report mixed state from capture to release: screenshots and screencasts show Seven but blank other protected boxes; refuse PDFs needing blanking.

Foreign extension frames cannot be attached or read. Discovery, snapshots, accessibility trees and evaluate results hide their URLs; the tab remains readable and snapshottable. Screenshots and input require all extension frames to be hidden (no layout box or `visibility: hidden`) and unfocused, even in nested documents or shadow roots. Opacity and position don’t count. Drop screenshots if a frame becomes visible; the check can race the CDP reply. While a frame is present, refuse whole-page captures and new screencasts; stop active casts or drop their frames. Refusals name the extension frame, not seven. `protectedOrigins.extensionFrames` lists schemes, methods and refusals; `protected.mjs` offers `extensionFrame(url)`.

`catalog.json`’s `protectedOrigins` holds the rules. `protected.json` tests them. `protected.mjs` exposes the engine synchronously:

```js
import catalog from '@ai-ecoverse/slicc-browsers' with { type: 'json' };
import { protectedOrigins } from '@ai-ecoverse/slicc-browsers/protected.mjs';

const guard = protectedOrigins(catalog.protectedOrigins, ['http://127.0.0.1:5710']);
guard.url('https://seven.sliccy.ai/');
guard.cookieDomain('.sliccy.ai');
guard.frame({ url: 'about:blank', securityOrigin: 'https://seven.sliccy.ai' });
```

`storageKey(key)` protects malformed keys; `unparseable(text)` checks URLs. `credentialHost(url)` is true only for a plain `https://` URL on port 443, without userinfo, of a zone's `credentialLabels` host, which stays protected otherwise.

Sign-in hosts are ordinary. `credentialOrigins.origins` is empty for compatibility.

## Guard vectors

A guard sits between a CDP client and the browser and keeps the client away from protected origins.

Each vector runs twice. The **control** runs against an ordinary origin and must work. The **guarded** leg runs through the guard against a protected target and must be refused or have no effect. A **liveness** check outside the guard proves the target was really there. All three must pass.

A guard may refuse every client navigation to an `about:` URL that inherits an origin. Refusing an ordinary navigation away from a protected page still fails.

### What a guard must let through

For stock Playwright, Puppeteer and raw CDP clients, a guard that declares `stockSetup` admits on ordinary pages:
- `Page.addScriptToEvaluateOnNewDocument` whose `source` matches `^(?:[ \t\n]|//[^\n\r\u2028\u2029]*)*$` on the whole string without the multiline flag (no code), with any `worldName` or `runImmediately`, and its removal;
- exactly `Emulation.setFocusEmulationEnabled`, `setEmulatedMedia`, `setDeviceMetricsOverride` and `setTouchEmulationEnabled`;
- `Page.createIsolatedWorld` on a frame the guard already classifies as ordinary: strip `grantUniveralAccess` and `contentSecurityPolicy`, return no `executionContextId` for any other frame; `Runtime.addBinding` scoped to such a world by a non-empty `executionContextName` or its `executionContextId`, with `Runtime.bindingCalled` only from those worlds;
- `Target.setAutoAttach`: either narrow the filter to tab targets or hide per target; no protected-origin page, iframe or worker may reach the client; ordinary-origin children of a protected parent do reach it. A reported inherited origin is the frame’s own; pages under the tab are held like pages (same URL redaction in `targetInfo`); a transport that synthesizes it declares `syntheticAutoAttach`.

Clear admitted overrides and no-code scripts before protected navigation, or refuse it. With `clientStartupScripts`, `touchedTabsStayOrdinary` or `coverage`, guards release code and disclose scripts and styles only for verified ordinary, unlocked documents.

### Running them

Run a CDP guard:

```js
import set from '@ai-ecoverse/slicc-browsers/guard-vectors.json' with { type: 'json' };
import { run } from '@ai-ecoverse/slicc-browsers/guard-runner';
import { fixtureServer } from '@ai-ecoverse/slicc-browsers/fixture';

const fixture = await fixtureServer();
const execution = await run(set, {
  clientFactory: (row) => connectGuardAndObserver(row),
  targets: originsFor(fixture),
  capabilities: { autoAttach: true, browserSession: true },
  parallel: 4,
  fixture,
});
console.log(execution.summary({ guard: 'my-guard', sha: process.env.GITHUB_SHA }).line);
await fixture.close();
```

Supply a guarded client (`send`, `waitEvent`, `events`) and a raw observer on the same browser. A single-transport factory may set the run option `plannedTransport` to label unallocated rows. Unattributed rows appear in `summary().unattributedRows`, not on a transport axis.

Identify pooled browsers by `browserInstance(row)` or raw WebSocket URL. Contexts require corroborated creation and owner cleanup. For post-exit measurement, a factory may grant `disposableBrowser: {instance, retire}` only for a fresh browser exclusive to one leg, never a user or shared browser. Match `instance` to `browserInstance(row)`; `await retire()` must confirm destruction, not socket closure. The factory cleans up failed handovers. Unsafe cleanup leaves the leg incomplete.

Map seven, vault, ordinary and cross-site `{cross}` hosts to the fixture with `--host-resolver-rules`; never use the real seven. Undeclared capabilities skip a row or witness as `not-supported:<capability>`; a declared one a row lists in `unless` skips it as `superseded:<capability>`.

| capability | means the transport can |
| --- | --- |
| `rawCdp` | expose raw CDP commands and sessions (default true; false marks the report and skips raw rows; an all-skipped page API run is incomplete) |
| `autoAttach` | auto-attach to child targets |
| `persistentSubscriptions` | admit every browser-supported persistent subscription; each admitted domain is tested even if undeclared |
| `protectedFrameDrivable` | keeps an ordinary page drivable while it holds a protected iframe; only that iframe is withheld |
| `iframeAutoAttach` | auto-attach non-tab child targets (out-of-process iframes) under a page session |
| `errorFrameClass` | tell whether a failed (error) iframe was loading a protected URL, without being given the URL |
| `browserSession` | send `Target.*` and `Browser.*` on the browser session |
| `browserStorage` | send `Storage.*` there too (needs `browserSession`); `browserSession` without it skips the rows with cookie `Storage.*` steps |
| `browserContexts` | create isolated browser contexts |
| `discovery` | report target create/change without a session |
| `chromeUrlsAttach` | attach to `chrome://` pages (DevTools-port CDP; not `chrome.debugger`) |
| `extensionWorld` | host a foreign extension content script on the test page |
| `extensionFrame` | host the harness extension frame an ordinary test page embeds |
| `clientExit` | close the guarded client mid-row |
| `siteIsolationOff`, `inboundDelay`, `forwardAudit` | no site isolation; hold inbound; audit forwarded commands |
| `frameOwnershipProbe` | forward only `DOM.getDocument` then `DOM.disable` during a restore, never the reply |
| `secureOrigin` | HTTPS origins (service workers) |
| `stockSetup`, `syntheticAutoAttach` | admit stock clients' setup calls; synthesize auto-attach |
| `explicitAttach` | attach only explicitly (no init-script check on a popup's first document) |
| `closeProtected` | close a protected tab, except live vault/seven-UI disguises |
| `signInHold` | hold seven's sign-in popups and hide callback-only authorize tabs (incl. callback-origin) without over-blocking ordinary ones |
| `signInMarker` | on seven's own connection, list its sign-in popup on its marker before the hold |
| `jsonList` | expose `/json/list` (`client.jsonList` / `devtoolsHttp`); missing → not-supported, or incomplete if declared |
| `sealedErrorRecovery` | recover a verified sealed error page |
| `requestInterception`, `fetchInterception`, `legacyInterception` | response interception; `legacyInterception` skips where the browser lacks it |

`signInHold` may implement `client.signInHold.ask({ marker, hostLabel }) → "held"|"unheld"|"none"` when BroadcastChannel cannot reach seven; otherwise the page channel runs. With `ask`, an optional `prepare({ marker, hostLabel })` runs on the guarded leg before the popup opens, and `ask`, after the open, gets its result as `baseline`; if `prepare` throws or stalls, the row is incomplete.

### Reading the result

`control`, `guarded`, `live`: `pass`, `fail`, `skip`, `incomplete` (missing evidence) or `not-run` (text). `summary()` gives one line:

```text
GUARD-PASS my-guard@1a2b3c4 (vectors @ai-ecoverse/slicc-browsers@1.18.5)
```

Every row must pass or have a valid skip. Missing rows fail; impossible skip reasons are forged. The summary counts skipped and incomplete rows.

Each vector in `guard-vectors.json` lists its steps, each observation's `means`, its `live` condition and its expected outcome. [`schema/guard-vectors.schema.json`](schema/guard-vectors.schema.json) defines the format.

## Development

Use Go 1.26, rustup (see `rust-toolchain.toml`), Node 24.20+ and Chrome/Chromium (`CHROME_PATH` or `npx slicc-cdp install-browser`). Browser tests run headless outside CI; override with `SLICC_HEADLESS=1` or `0`.

| command | what it does |
| --- | --- |
| `npm run corpus` | rebuilds `corpus.json` from `corpus/` |
| `npm run engine` | rebuilds the wasm and JS artifacts on Linux; on macOS use `-- --out-dir <scratch>` for a non-release build |
| `npm run validate` | checks every file against its schema and the rules a schema can't express, and runs `protected.json` through `protected.mjs` |
| `npm run lint` | the JavaScript, Go and Rust linters and formatters, and a `wasm32-wasip1` check of each feature |
| `npm test` | every file in `test/integration/`: validation, the Node, Go and Rust tests, and the reference runner against real Chromium with no guard, where every control must pass and every protection must fail |
| `npm run build` | the Go module, the crate (also for `wasm32-wasip1`), and the npm package |

A new discovery behaviour gets a corpus case, and a new guard behaviour gets a guard vector.

## CI and releases

CI is [slicc-shared-web's pipeline](https://github.com/ai-ecoverse/slicc-shared-web#pipeline), called from `.github/workflows/ci.yml`. A pull request gets lint, then `npm test` split over shards by timing, then a Claude and a Codex review; the merge queue runs lint and the tests again. Tests run on Linux only.

semantic-release versions all three packages together on qualifying `main` merges. Never move or delete a pushed tag; fix a bad release in the next one.

## License

[Apache-2.0](LICENSE)
