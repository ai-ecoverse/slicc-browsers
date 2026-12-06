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
  ['named.mjs', 'test/integration/testdata/named.mjs'],
  ['contract_test.go.in', 'test/integration/stock_contract_test.go'],
  ['client.mjs', 'test/integration/testdata/stock-download-controls.mjs'],
])
  copyFileSync(new URL(source, import.meta.url), join(dir, dest));
function insert(file, anchor, addition) {
  const path = join(dir, cdp + file),
    s = readFileSync(path, 'utf8');
  assert.equal(s.split(anchor).length, 2);
  writeFileSync(path, s.replace(anchor, anchor + addition));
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
  `\n\tif m.Method == "Browser.downloadWillBegin" || m.Method == "Browser.downloadProgress" || stockWindowReply(m) { defer func() { stockDelivered(verdict, m.ID != nil) }() }`
);
insert(
  'relay.go',
  'w := rl.g.beginPublication(original, data)',
  '\n snapshot := rl.g.stockBrowserSnapshot(data)'
);
insert('relay.go', 'rl.g.finishPublication(w, err == nil)', '\n snapshot.finish(n, len(msg), err)');
