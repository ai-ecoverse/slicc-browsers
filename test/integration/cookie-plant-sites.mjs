export function cookiePlantSites(origin, fault) {
  const negativeControl =
    fault?.admitProtectedNavigation === true &&
    (Boolean(fault.allowPlantPaths?.length) || fault.missObsFoldDomain === true);
  const hosts = negativeControl
    ? ['cross.test', 'vault.cross.test']
    : ['seven.sliccy.ai', 'vault.sliccy.ai'];
  const [seven, vault] = hosts.map(origin);
  return {
    hosts,
    targets: { seven, vault },
    cookieOnlyOrigins: negativeControl ? [seven, vault] : [],
  };
}
