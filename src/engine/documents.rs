use super::dispatch::{text, Proof};
use super::page::Partition;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

fn positive(v: &Value) -> Option<u64> {
    v.as_u64().filter(|id| *id > 0)
}
fn is_owner(n: &Value) -> bool {
    matches!(
        text(n, "nodeName").map(str::to_ascii_uppercase).as_deref(),
        Some("IFRAME" | "FRAME" | "PORTAL" | "FENCEDFRAME")
    ) || n.get("frameId").is_some()
        || n.get("contentDocument").is_some()
}
fn ax_values(v: &mut Value, visible: &BTreeSet<u64>, depth: usize) -> Option<()> {
    if depth > 64 {
        return None;
    }
    match v {
        Value::Object(map) => {
            if let Some(nodes) = map.get_mut("relatedNodes") {
                let related = nodes.as_array_mut()?;
                if related.iter().any(|n| {
                    positive(&n["backendDOMNodeId"]).is_none_or(|id| !visible.contains(&id))
                }) {
                    map.remove("relatedNodes");
                    map.remove("value");
                }
            }
            if let Some(sources) = map.get_mut("sources") {
                let before = sources.clone();
                ax_values(sources, visible, depth + 1)?;
                if *sources != before {
                    map.remove("value");
                }
            }
            for (key, child) in map.iter_mut() {
                if key != "sources" {
                    ax_values(child, visible, depth + 1)?
                }
            }
        }
        Value::Array(a) => {
            for child in a {
                ax_values(child, visible, depth + 1)?
            }
        }
        _ => (),
    }
    Some(())
}

fn scrub(n: &mut Value, origin: &str) -> Option<()> {
    if let Some(attrs) = n.get_mut("attributes") {
        let a = attrs.as_array_mut()?;
        if a.len() % 2 != 0 {
            return None;
        }
        for pair in a.chunks_exact_mut(2) {
            let name = pair[0].as_str()?.to_ascii_lowercase();
            pair[1].as_str()?;
            match name.as_str() {
                "src" => pair[1] = json!(origin),
                "srcdoc" | "name" | "title" => pair[1] = json!(""),
                _ => (),
            }
        }
    }
    for key in ["name", "value", "nodeValue"] {
        if n.get(key).is_some() {
            n[key] = json!("")
        }
    }
    Some(())
}

struct Dom<'a, 'b> {
    page: &'a Partition<'b>,
    index: BTreeMap<u64, usize>,
    locations: Vec<(String, Option<u64>)>,
    owners: BTreeMap<u64, usize>,
    owner_frames: Vec<String>,
    docs: Vec<String>,
    withheld: BTreeSet<u64>,
}
impl Dom<'_, '_> {
    fn walk(
        &mut self,
        n: &Value,
        frame: &str,
        parent: Option<u64>,
        boundary: bool,
        depth: usize,
    ) -> Option<Option<Value>> {
        if depth > 128 {
            return None;
        }
        let id = positive(n.get("nodeId")?)?;
        let p = self.page.frames.get(frame)?;
        if (n["nodeType"] == 9) != boundary
            || n.get("parentId").is_some_and(|v| positive(v) != parent)
        {
            return None;
        }
        if self.index.insert(id, self.locations.len()).is_some() {
            return None;
        }
        self.locations.push((frame.to_owned(), parent));
        if boundary {
            if self.docs.iter().any(|f| f == frame) {
                return None;
            }
            self.docs.push(frame.to_owned());
        }
        let hidden = p.class.protected
            || self.page.below_failed_child(p)
            || parent.is_some_and(|id| self.withheld.contains(&id));
        if hidden {
            self.withheld.insert(id);
        }
        let mut out = n.clone();
        let child = if is_owner(n) {
            let fid = text(n, "frameId")?;
            let f = self.page.frames.get(fid)?;
            if f.facts.parent_id.as_deref() != Some(frame) {
                return None;
            }
            self.owners.insert(id, self.owner_frames.len());
            self.owner_frames.push(fid.into());
            if f.class.protected {
                scrub(&mut out, if f.foreign_extension { "" } else { f.origin() })?;
            }
            Some(fid)
        } else {
            None
        };
        if let Some(doc) = n.get("contentDocument") {
            match self.walk(doc, child?, Some(id), true, depth + 1)? {
                Some(result) => out["contentDocument"] = result,
                None => {
                    out.as_object_mut()?.remove("contentDocument");
                }
            }
        }
        for key in ["children", "shadowRoots", "pseudoElements"] {
            if let Some(a) = n.get(key) {
                let mut result = vec![];
                for e in a.as_array()? {
                    if let Some(v) = self.walk(e, frame, Some(id), false, depth + 1)? {
                        result.push(v)
                    }
                }
                out[key] = Value::Array(result);
            }
        }
        for key in ["templateContent", "importedDocument"] {
            if let Some(e) = n.get(key) {
                if e["nodeType"] == 9 {
                    return None;
                }
                out[key] = self
                    .walk(e, frame, Some(id), false, depth + 1)?
                    .unwrap_or(Value::Null);
            }
        }
        if hidden {
            return Some(None);
        }
        Some(Some(out))
    }
}

impl Proof<'_, '_> {
    pub(super) fn dom(&self, v: &Value, flat: bool) -> Option<Value> {
        let root = self.page.root?;
        let mut doc = Dom {
            page: self.page,
            index: BTreeMap::new(),
            locations: vec![],
            owners: BTreeMap::new(),
            owner_frames: vec![],
            docs: vec![],
            withheld: BTreeSet::new(),
        };
        if !flat {
            return Some(json!({"root":doc.walk(v.get("root")?,root,None,true,0)??}));
        }
        let nodes = v["nodes"].as_array()?;
        let mut index = BTreeMap::new();
        let mut children: Vec<(u64, u64)> = vec![];
        let mut first = None;
        for (i, n) in nodes.iter().enumerate() {
            let id = positive(n.get("nodeId")?)?;
            if index.insert(id, i).is_some() {
                return None;
            }
            if let Some(pid) = n.get("parentId") {
                children.push((positive(pid)?, id))
            } else if first.replace(id).is_some() {
                return None;
            }
        }
        let mut left = vec![(first?, root.to_owned(), None, true)];
        children.sort_unstable();
        let children_of = |id| {
            &children[children.partition_point(|(p, _)| *p < id)
                ..children.partition_point(|(p, _)| *p <= id)]
        };
        let mut projected: Vec<Option<Value>> = vec![None; nodes.len()];
        let mut settled = BTreeSet::new();
        while let Some((id, mut frame, parent, mut boundary)) = left.pop() {
            if !settled.insert(id) {
                return None;
            }
            let i = *index.get(&id)?;
            let n = nodes.get(i)?;
            if let Some((placed, pid)) = doc.index.get(&id).and_then(|i| doc.locations.get(*i)) {
                if *pid != parent {
                    return None;
                }
                frame = placed.clone();
                if !doc.withheld.contains(&id) {
                    return None;
                }
            } else {
                if n["nodeType"] == 9 && !boundary {
                    frame = doc.owner_frames.get(*doc.owners.get(&parent?)?)?.clone();
                    boundary = true;
                }
                if let Some(safe) = doc.walk(n, &frame, parent, boundary, 0)? {
                    projected[i] = Some(safe);
                }
            }
            left.extend(
                children_of(id)
                    .iter()
                    .map(|(_, i)| (*i, frame.clone(), Some(id), false)),
            );
            if let Some(nested) = n
                .get("contentDocument")
                .and_then(|d| positive(&d["nodeId"]))
            {
                if !index.contains_key(&nested) {
                    let f = &doc.locations.get(*doc.index.get(&nested)?)?.0;
                    left.extend(
                        children_of(nested)
                            .iter()
                            .map(|(_, i)| (*i, f.clone(), Some(nested), false)),
                    );
                }
            }
        }
        if settled.len() != index.len() {
            return None;
        }
        Some(json!({"nodes":projected.into_iter().flatten().collect::<Vec<_>>()}))
    }

    pub(super) fn ax(&self, result: &Value, one: bool) -> Option<Value> {
        let nodes = if one {
            std::slice::from_ref(result.get("node")?)
        } else {
            result["nodes"].as_array()?.as_slice()
        };
        let mut index: Vec<_> = nodes
            .iter()
            .enumerate()
            .map(|(i, n)| Some((text(n, "nodeId")?, i)))
            .collect::<Option<_>>()?;
        index.sort_unstable();
        if index.windows(2).any(|p| p[0].0 == p[1].0) {
            return None;
        }
        let find = |id: &str| {
            index
                .binary_search_by(|(key, _)| key.cmp(&id))
                .ok()
                .map(|i| index[i].1)
        };
        let mut protected = vec![None; nodes.len()];
        let mut visiting = vec![false; nodes.len()];
        for i in 0..nodes.len() {
            let mut at = i;
            let mut path = vec![];
            let hidden = loop {
                if let Some(b) = protected[at] {
                    break b;
                }
                if std::mem::replace(&mut visiting[at], true) {
                    return None;
                }
                path.push(at);
                if let Some(f) = text(&nodes[at], "frameId") {
                    let placed = self.page.frames.get(f)?;
                    break placed.class.protected || self.page.below_failed_child(placed);
                }
                at = find(text(&nodes[at], "parentId")?)?;
            };
            for at in path {
                protected[at] = Some(hidden);
            }
        }
        let hidden = |id: &str| find(id).and_then(|i| protected[i]).unwrap_or(true);
        let owner = |n: &Value| {
            matches!(
                n.pointer("/role/value").and_then(Value::as_str),
                Some("Iframe" | "IframePresentational" | "EmbeddedObject")
            )
        };
        let visible: BTreeSet<_> = nodes
            .iter()
            .filter(|n| !owner(n) && text(n, "nodeId").is_some_and(|id| !hidden(id)))
            .filter_map(|n| positive(&n["backendDOMNodeId"]))
            .collect();
        let mut kept = vec![];
        for n in nodes {
            if hidden(text(n, "nodeId")?) {
                continue;
            }
            let mut out = n.clone();
            let owner = owner(n);
            let mut scrub_owner = false;
            if let Some(ids) = n.get("childIds") {
                let mut safe = vec![];
                for id in ids.as_array()? {
                    let id = id.as_str()?;
                    if hidden(id) {
                        scrub_owner = true
                    } else {
                        safe.push(id)
                    }
                }
                out["childIds"] = json!(safe);
            }
            if owner && !scrub_owner {
                let child = self.facts["axOwners"]
                    .get(text(n, "nodeId")?)
                    .and_then(Value::as_str);
                scrub_owner = child
                    .and_then(|f| self.page.frames.get(f))
                    .is_none_or(|p| p.class.protected || self.page.below_failed_child(p));
            }
            if owner && scrub_owner {
                for k in [
                    "name",
                    "description",
                    "value",
                    "properties",
                    "ignoredReasons",
                ] {
                    out.as_object_mut()?.remove(k);
                }
            }
            if text(n, "parentId").is_some_and(hidden) {
                out.as_object_mut()?.remove("parentId");
            }
            ax_values(&mut out, &visible, 0)?;
            kept.push(out);
        }
        if one {
            Some(json!({"node":kept.pop()?}))
        } else {
            Some(json!({"nodes":kept}))
        }
    }
}
