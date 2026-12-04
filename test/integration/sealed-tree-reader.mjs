export const treeRead = (method) =>
  method === 'Page.getFrameTree' || method === 'Page.getResourceTree';

export function sealedTreeReader(catalog, reader, frames, shields, sessions, learn, traffic) {
  const refuse = () => {
    const message = catalog.refusal('reply.unprojectable');
    throw Object.assign(new Error(message), { cdp: { code: -32000, message } });
  };
  return async (method, params, sid) => {
    if (!catalog) return;
    const target = sessions.get(sid);
    const root = () => {
      learn();
      if (sessions.get(sid) !== target) refuse();
      return traffic.facts(frames.get(target));
    };
    const identity = (f) =>
      f && [f.id, f.parentId, f.loaderId, f.url, f.unreachableUrl, f.securityOrigin, f.originRead];
    const snapshot = async () => {
      const before = root();
      if (before && catalog.frame(before)) refuse();
      if (!before || !catalog.sealed(before)) return;
      const raw = [...shields].find(([, s]) => s.targetId === target)?.[0];
      if (!raw) refuse();
      const { frameTree } = await reader.send('Page.getFrameTree', {}, raw);
      const at = JSON.stringify(identity(before));
      if (
        JSON.stringify(identity(traffic.facts(frameTree.frame))) !== at ||
        JSON.stringify(identity(root())) !== at ||
        shields.get(raw)?.targetId !== target
      )
        refuse();
      const list = [];
      const collect = ({ frame, childFrames = [] }, parent) => {
        if (frame.parentId !== parent) refuse();
        list.push(traffic.facts(parent ? { ...frame, type: 'iframe' } : frame));
        for (const child of childFrames) collect(child, frame.id);
      };
      collect(frameTree);
      const revision = JSON.stringify(list.map(identity));
      const page = { frames: list, revision };
      const addressed = {
        level: 'page',
        sessionId: sid,
        revision,
        visibility: 'public',
        boundFrames: list.map((f) => f.id),
        frame: { sessionId: sid, revision, frameId: before.id, loaderId: before.loaderId },
      };
      return { page, addressed };
    };
    const start = await snapshot();
    if (start) {
      const verdict = catalog.command({ method, params, ...start });
      if (verdict.action !== 'allow' || verdict.replyFilter !== 'frameTree') refuse();
    }
    return async (result) => {
      const end = await snapshot();
      if (!start && !end) {
        if (catalog.sealed(result?.frameTree?.frame)) refuse();
        return;
      }
      if (!end || !start || end.page.revision !== start.page.revision) refuse();
      const verdict = catalog.reply({
        ...end,
        method,
        params,
        result,
        observed: { mixed: catalog.page(start.page).mixed, revision: start.page.revision },
      });
      if (verdict.action === 'refuse') refuse();
      return verdict.result;
    };
  };
}
