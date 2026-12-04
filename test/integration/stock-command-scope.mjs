import catalog from '../../catalog.json' with { type: 'json' };

const { knownDomains, neverForward } = catalog.commandScope;

export function checkStockScope(method) {
  const domain = method.split('.')[0];
  if (
    !knownDomains.includes(domain) ||
    neverForward.includes(method) ||
    neverForward.includes(domain + '.*')
  ) {
    throw Error('slicc: refused: stock command outside catalog scope: ' + method);
  }
}
