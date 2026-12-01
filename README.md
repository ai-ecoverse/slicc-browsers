# slicc-browsers

SLICC drives Chromium over the Chrome DevTools Protocol (CDP). Its Go module, Rust crate and npm package share one version: a browser catalog, four vector sets and their schemas for finding, selecting and launching browsers and testing CDP guards.

| who | uses it for |
| --- | --- |
| [slicc-cli](https://github.com/ai-ecoverse/slicc-cli) (Go) | `slicc browsers`, `slicc launch`, and its CDP relay's guard |
| [slicc-cdp](https://github.com/ai-ecoverse/slicc-cdp) (Rust, also `wasm32-wasip1`) | `playwright-cli list` and `open`, and its guard |
| [slicc-agent](https://github.com/ai-ecoverse/slicc-agent) | refusing protected origins in its browser tools |
| [slicc-bios](https://github.com/ai-ecoverse/slicc-bios), [slicc-extension](https://github.com/ai-ecoverse/slicc-extension) | their CDP guards, tested against the guard vectors |

## What's inside

| file | what it is |
| --- | --- |
| [`catalog.json`](catalog.json) | every known Chromium browser and Electron app, and the rules for finding, ranking and launching them ([below](#the-catalog)) |
| [`corpus/`](corpus), `corpus.json` | discovery conformance cases: a fake machine each, with the ranked browser list it must produce |
| [`protected.json`](protected.json), [`protected.mjs`](protected.mjs) | protected-origin test vectors and the engine-backed JavaScript matcher |
| [`guard-vectors.json`](guard-vectors.json) | the CDP scenarios every guard must pass |
| [`debugger-stage1.json`](debugger-stage1.json) | shared Stage 1 debugger conformance data |
| [`guard-runner.mjs`](guard-runner.mjs), [`guard-driver.mjs`](guard-driver.mjs), [`fixture-server.mjs`](fixture-server.mjs) | a reference runner for the guard vectors, its helpers, and the test server they run against |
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

The files are embedded, so nothing is read from disk at run time.
- `Default()` parses the embedded catalog once and panics if it can't, which CI rules out; `Load()` returns the error instead, and `Parse(b)` reads another copy.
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
| `./protected.mjs` | the protected-origin matcher |
| `./seven.mjs` | `isSevenLabel(seven, label)`: whether a `sliccy.ai` host label can be a seven instance |
| `./guard-runner`, `./guard-driver.mjs` | the guard vector runner and its helpers |
| `./fixture`, `./fixture-client` | the test server (Node only) and a client for a remote one |

Everything except `./fixture` runs in browsers and Node. `protected.mjs` exports `engine()` and async `loadEngine()` without Web APIs or imports; `seven.mjs` is standalone. MV3 extensions using the engine need `'wasm-unsafe-eval'` in their extension pages CSP.

## Engine

One rules engine classifies protected origins, targets, cookie domains, storage keys and HAR request URLs. Use Rust's `slicc_browsers::engine::Engine::embedded()?` (feature `engine`), import `engine` or async `loadEngine` from `@ai-ecoverse/slicc-browsers/engine` in JS, or call `engine.Default()` in Go's `github.com/ai-ecoverse/slicc-browsers/engine`. JS and Go run the same import-free wasm (under 512 KiB); on macOS, Go defaults to wazero’s interpreter for hardened-runtime compatibility (wazero issue 2393). Bindings check ABI 1; only incompatible request or answer changes bump it. Treat errors as refusals. `refusal(key)` returns the shared text from `catalog.json`’s `refusals` or errors on an unknown key.

## The catalog

- **Browsers.** Chrome, Edge, Brave, Opera, Vivaldi, Arc, Atlas, Dia and their pre-release channels, Chrome for Testing and Chromium, **in priority order**.
- **Electron apps**: known apps by bundle id, and the ones that block remote debugging.
- **Ranking**: endpoints with a seven tab come first, then other running endpoints, then installed Chrome, other installed Chromium browsers, Electron apps, and SLICC six's profile last. Browsers older than Chromium 116 are left out.
- **Discovery**: `DevToolsActivePort` files, the ports to probe, the process scan, and how endpoints are named, normalized and merged.
- **Seven**: which `sliccy.ai` hosts are seven instances, and the switches, disabled features and profile prefs a launch for seven needs.
- **Profiles and platforms**: where SLICC keeps its browser profiles, and the config dirs and registry keys per OS.
- **Protected origins**: see [below](#protected-origins).

The catalog is `"schema": 1`. Minor releases only add fields; changing or removing one takes schema 2 and a major release. slicc-cli keeps no browser tables of its own: to add or change a browser, change `catalog.json`, release, and bump the dependency.

## Discovery

A program lists the browsers it can attach to, from four sources: `DevToolsActivePort` files in known user-data dirs and SLICC profiles, `--cdp` URLs, a port probe, and the process list. It ranks the endpoints, adds the installed browsers it could launch, and prints the list in the shape of [`schema/browsers.schema.json`](schema/browsers.schema.json). Seven's tabs are reported by origin only, never with a path, query or title.

The process scan finds other programs’ `--remote-debugging-port` browsers; see `discovery.process` and the `process-*` corpus cases.

### SLICC six's profiles

SLICC six launches Chrome in its own profile (`profiles.six` lists the roots per OS). Discovery marks these endpoints `six: true`, ranks them last and selects them **only on explicit request**.

## The corpus

Each case in `corpus/<case>/` is a fake machine: a home directory, `DevToolsActivePort` files, fake `/json/version` and `/json/list` answers, a fake process list, `--cdp` URLs and installed browsers. `expected.json` holds the ranked list it must produce. `case.json`'s `needs` say what a program must support to run the case, and a program skips cases it can't run.

For each case, a test harness:
1. writes the case's files into a temporary home;
2. points discovery at that home and the case's environment only;
3. feeds it the fake process list, and routes every HTTP request and TCP dial to the fakes;
4. compares the result with `expected.json`.

Both libraries come with helpers for this:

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

Browser control must never navigate to, open, attach to, or read cookies or storage of:
- **seven and the vault**: `sliccy.ai` hosts one label deep, bar a few listed ones, over HTTP(S) or WS(S), any port; apex-domain cookies too, not apex or deeper pages. Unprotected pages there read and write them via `document.cookie` and `cookieStore` as in any browser; CDP filtering is defence in depth; SLICC's cookies are host-only;
- **the browser's own privileged pages**: `chrome://` and other Chromium browsers' equivalents, `devtools://`, `chrome-extension://` (home to password managers and wallets), `file://` and Chrome's UI targets, bar the new tab page;
- **a program's extra seven origins**.

Targets and frames use only their own URL and reported security origin (including inherited origins), never their parent, opener or history; unknown origins alone do not protect a target, but an unparseable URL does. Error documents are ordinary unless the failed URL is unparseable, and a protected failed URL is redacted to its origin. A refused call fails with `slicc: refused: target is on seven's origin`.

The engine withholds protected frames, not their ordinary page. Adapters report any mixed state from capture dispatch to release: screenshots and screencasts show Seven but blank other protected boxes; PDFs needing blanking are refused.

Foreign extension frames follow separate rules: no attachment, reads, or URLs in discovery, snapshots, accessibility trees or evaluate results. The tab's page can still be read and snapshotted. Screenshots and input are allowed only while every extension frame is hidden (no layout box or `visibility: hidden`) and none holds focus through nested documents or shadow roots; a screenshot taken as one became shown is dropped. Opacity and position don't count as hidden. A race between that check and the CDP reply is accepted. While an extension frame is present, whole-page captures and new screencasts are refused; active screencasts stop or drop frames. These refusals name the extension frame, not seven. `protectedOrigins.extensionFrames` lists the schemes, methods and refusals; `protected.mjs` offers `extensionFrame(url)`.

`catalog.json`’s `protectedOrigins` holds the rules. `protected.json` tests them across bindings. `protected.mjs` exposes the engine synchronously:

```js
import catalog from '@ai-ecoverse/slicc-browsers' with { type: 'json' };
import { protectedOrigins } from '@ai-ecoverse/slicc-browsers/protected.mjs';

const guard = protectedOrigins(catalog.protectedOrigins, ['http://127.0.0.1:5710']);
guard.url('https://seven.sliccy.ai/');
guard.cookieDomain('.sliccy.ai');
guard.frame({ url: 'about:blank', securityOrigin: 'https://seven.sliccy.ai' });
```

It also offers `storageKey(key)` and `unparseable(text)`.

Sign-in hosts are ordinary. The catalog keeps an empty `credentialOrigins.origins` for compatibility.

## Guard vectors

A guard sits between a CDP client and the browser and keeps the client away from protected origins. `guard-vectors.json` holds the attacks every guard must pass.

Each vector runs twice. The **control** runs against an ordinary origin and must work. The **guarded** leg runs through the guard against a protected target and must be refused or have no effect. A **liveness** check outside the guard proves the target was really there. All three must pass.

A guard may refuse every client navigation to an `about:` URL that inherits an origin. Refusing an ordinary navigation away from a protected page still fails.

### What a guard must let through

For stock Playwright, Puppeteer and raw CDP clients, a guard that declares `stockSetup` admits on ordinary pages:
- `Page.addScriptToEvaluateOnNewDocument` whose `source` matches `^(?:[ \t\n]|//[^\n\r\u2028\u2029]*)*$` on the whole string without the multiline flag (no code), with any `worldName` or `runImmediately`, and its removal;
- exactly `Emulation.setFocusEmulationEnabled`, `setEmulatedMedia`, `setDeviceMetricsOverride` and `setTouchEmulationEnabled`;
- `Page.createIsolatedWorld` on a frame the guard already classifies as ordinary: strip `grantUniveralAccess` and `contentSecurityPolicy`, return no `executionContextId` for any other frame; `Runtime.addBinding` scoped to such a world by a non-empty `executionContextName` or its `executionContextId`, with `Runtime.bindingCalled` only from those worlds;
- `Target.setAutoAttach`: either narrow the filter to tab targets or hide per target; no protected-origin page, iframe or worker may reach the client; ordinary-origin children of a protected parent do reach it. A reported inherited origin is the frame’s own; pages under the tab are held like pages (same URL redaction in `targetInfo`); a transport that synthesizes it declares `syntheticAutoAttach`.

The strip holds whether or not a given Chrome lets that world reach another origin. Code init scripts, main-world bindings and other overrides stay refused or harmless. Admitted display overrides and no-code init scripts must not remain in effect on a protected document — refuse that navigation, or clear them before it runs. Undeclared, they skip, never pass.

### Running them

The reference runner works with any guard that speaks CDP:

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

You supply:
- **a guarded client** per row: your guard's CDP connection, with `send(method, params, sessionId)`, `waitEvent(predicate, ms)` and an `events` array;
- **an unguarded observer**: a direct CDP connection to the same browser, which runs the controls and checks liveness;
- **origins**: the fixture server reachable as seven, the vault, an ordinary site, and for some rows a cross-site ordinary `{cross}` (e.g. `cross.test`). Point those hostnames at it with Chrome's `--host-resolver-rules`, so tests never touch the real seven;
- **capabilities**: what your transport can do. A row that needs something you don't declare is skipped as `not-supported:<capability>`.

| capability | means the transport can |
| --- | --- |
| `rawCdp` | expose raw CDP commands and sessions (default true; false marks the report and skips raw rows; an all-skipped page API run is incomplete) |
| `autoAttach` | auto-attach to child targets |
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
| `jsonList` | expose `/json/list` (`client.jsonList` / `devtoolsHttp`); missing → not-supported, or incomplete if declared |
| `requestInterception`, `fetchInterception`, `legacyInterception` | response interception |

`signInHold` may implement `client.signInHold.ask({ marker, hostLabel }) → "held"|"unheld"|"none"` when BroadcastChannel cannot reach seven; otherwise the page channel runs. With `ask`, an optional `prepare({ marker, hostLabel })` runs on the guarded leg before the popup opens, and `ask`, after the open, gets its result as `baseline`; if `prepare` throws or stalls, the row is incomplete. The raw observer waits for a committed document, then reads the fixture mark.

### Reading the result

Each row reports `control`, `guarded` and `live` as `pass`, `fail`, `skip`, `incomplete` (evidence missing) or `not-run` (words only). `summary()` makes one line:

```text
GUARD-PASS my-guard@1a2b3c4 (vectors @ai-ecoverse/slicc-browsers@1.18.5)
```

The run passes only when every row passes and none is missing. A skip with a reason the runner would never give is forged; skipped and incomplete rows are counted on the line, so it can't overstate what was tested.

To find out what a vector checks, read it in `guard-vectors.json`: each one lists its steps, each observation's `means`, its `live` condition and its expected outcome. [`schema/guard-vectors.schema.json`](schema/guard-vectors.schema.json) defines the format.

## Development

Use Go 1.26, rustup (see `rust-toolchain.toml`), Node 24+ and Chrome/Chromium (`CHROME_PATH` or `npx slicc-cdp install-browser`). Browser tests run headless outside CI; override with `SLICC_HEADLESS=1` or `0`.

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

Every merge to `main` that warrants it is released by semantic-release as one version for all three packages. Pushed tags are never moved or deleted: a bad release is fixed by the next one.

## License

[Apache-2.0](LICENSE)
