import assert from 'node:assert/strict';
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.argv[2];
const locked = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8')).packages;
for (const [name, v] of [
  ['playwright-core', '1.65.1'],
  ['puppeteer-core', '25.19.0'],
])
  assert.equal(locked['node_modules/' + name].version, v);
const cdp = 'internal/caps/cdp/';
for (const [source, dest] of [
  ['decisions.go.in', cdp + 'stock_contract.go'],
  ['named.go.in', cdp + 'stock_named.go'],
  ['named_test.go.in', cdp + 'stock_named_test.go'],
  ['window.go.in', cdp + 'stock_window.go'],
  ['window_test.go.in', cdp + 'stock_window_test.go'],
  ['named.mjs', 'test/integration/testdata/named.mjs'],
  ['contract_test.go.in', 'test/integration/stock_contract_test.go'],
  ['client.mjs', 'test/integration/testdata/stock-download-controls.mjs'],
])
  copyFileSync(new URL(source, import.meta.url), join(dir, dest));
function replace(file, anchor, replacement) {
  const path = join(dir, cdp + file),
    s = readFileSync(path, 'utf8');
  assert.equal(s.split(anchor).length, 2);
  writeFileSync(
    path,
    s.replace(anchor, () => replacement)
  );
}
function insert(file, anchor, addition) {
  replace(file, anchor, anchor + addition);
}
insert('guard.go', 'type guard struct {', '\n stockOwner *stockBrowserOwner');
insert(
  'bootstrap.go',
  'rl.g.endRootRead()',
  '\n if err:=rl.g.stockIdentifyBrowser(ctx,rl.syncCall); err!=nil{return err}'
);
insert(
  'guard.go',
  'func (g *guard) destroyedLocked(id string) (page, send [][]byte) {',
  '\n if o:=g.stockOwner; o!=nil && o.id==id{g.stockOwner=nil}'
);
insert(
  'guard.go',
  'func (g *guard) record(info targetInfo) (*target, [][]byte) {',
  '\n if o:=g.stockOwner; o!=nil && o.id==info.TargetID && info.Type!="browser"{g.stockOwner=nil}'
);
insert(
  'guard_page.go',
  'func (g *guard) admitBrowserCommandLocked(c *command) pageVerdict {',
  '\n\tif why := g.stockDecision(c); why != "" { return pageVerdict{reply:refusal(c.id,c.session,why)} }'
);
insert(
  'guard_browser.go',
  '\tg.docIdentitySeq++',
  `\n\tif m.Method == "Browser.downloadWillBegin" || m.Method == "Browser.downloadProgress" { defer func() { stockDelivered(verdict) }() }`
);
insert(
  'relay.go',
  'w := rl.g.beginPublication(original, data)',
  '\n snapshot := rl.g.stockBrowserSnapshot(data)'
);
insert(
  'relay.go',
  'rl.g.finishPublication(w, err == nil)',
  '\n snapshot.finish(n, len(msg), err)\n window.finish(n,len(msg),err)'
);
insert('guard.go', 'type session struct {', '\n stockPage string');
insert('guard_page.go', 'type command struct {', '\n stockWindowQuery string');
insert('guard_page.go', 'type pageVerdict struct {', '\n stockWindow *stockWindowProof');
insert(
  'browserwindow.go',
  'if !ok || len(g.windowWork) >= maxWindowPending || g.relaySession == "" {\n\t\treturn pageVerdict{reply: g.windowRefusalLocked(c)}\n\t}',
  '\n if c.method=="Browser.getWindowForTarget" {c.stockWindowQuery=stockIdentity();if why:=g.stockDecision(c);why!="" {return pageVerdict{reply:refusal(c.id,c.session,why)}}}'
);
replace(
  'browserwindow.go',
  'return pageVerdict{reply: encode(map[string]any{"id": c.id, "sessionId": c.session, "result": result})}',
  'reply:=encode(map[string]any{"id": c.id, "sessionId": c.session, "result": result});return pageVerdict{reply:reply,stockWindow:g.stockCheckedWindow(a,window,reply)}'
);
replace('browserwindow.go', 'rl.writePage(v.reply)', 'rl.stockWritePage(v.reply,v.stockWindow)');
insert(
  'relay.go',
  'func (rl *relay) writePage(data []byte) error {',
  '\n return rl.stockWritePage(data,nil)\n}\nfunc (rl *relay) stockWritePage(data []byte, proof *stockWindowProof) error {'
);
insert(
  'relay.go',
  'snapshot := rl.g.stockBrowserSnapshot(data)',
  '\n window := rl.g.stockWindowSnapshot(proof,original,data)'
);
