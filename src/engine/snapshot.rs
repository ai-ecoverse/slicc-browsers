use super::dispatch::{keys, Proof};
use serde_json::{json, Value};

fn index(v: &Value) -> Option<usize> {
    usize::try_from(v.as_u64()?).ok()
}
fn array<'a>(v: &'a Value, k: &str) -> Option<&'a [Value]> {
    Some(v.get(k)?.as_array()?.as_slice())
}
struct Strings<'a> {
    input: &'a [Value],
    values: Vec<String>,
    mapped: Vec<Option<usize>>,
    extras: Vec<usize>,
}
impl Strings<'_> {
    fn read(&self, v: &Value) -> Option<&str> {
        self.input.get(index(v)?)?.as_str()
    }
    fn intern(&mut self, s: String) -> Value {
        if let Some(id) = self.extras.iter().find(|i| self.values[**i] == s) {
            return json!(id);
        } else {
            self.extras.push(self.values.len());
        }
        self.values.push(s);
        json!(self.values.len() - 1)
    }
    fn remap(&mut self, v: &mut Value) -> Option<()> {
        if v.as_i64() == Some(-1) {
            return Some(());
        }
        let old = index(v)?;
        let entry = self.mapped.get_mut(old)?;
        let new = *entry.get_or_insert_with(|| self.values.len());
        if new == self.values.len() {
            self.values.push(self.input[old].as_str()?.to_owned());
        }
        *v = json!(new);
        Some(())
    }
    fn column(&mut self, v: &mut Value) -> Option<()> {
        for s in v.as_array_mut()? {
            self.remap(s)?
        }
        Some(())
    }
}

fn sparse(v: &Value, limit: usize) -> Option<Vec<(usize, usize)>> {
    if v.is_null() {
        return Some(vec![]);
    }
    let ids = array(v, "index")?;
    let values = array(v, "value")?;
    if ids.len() != values.len() {
        return None;
    }
    let mut seen = vec![false; limit];
    ids.iter()
        .zip(values)
        .map(|(n, x)| {
            let i = index(n)?;
            (!std::mem::replace(seen.get_mut(i)?, true)).then_some((i, index(x)?))
        })
        .collect()
}

impl Proof<'_, '_> {
    pub(super) fn snapshot(&self, result: &Value) -> Option<Value> {
        let docs = array(result, "documents")?;
        let input = array(result, "strings")?;
        if input.iter().any(|s| !s.is_string()) {
            return None;
        }
        let mut strings = Strings {
            input,
            mapped: vec![None; input.len()],
            extras: vec![],
            values: vec![],
        };
        let mut ids = Vec::new();
        let mut frames = vec![];
        for doc in docs {
            let fid = strings.read(&doc["frameId"])?;
            ids.push(fid.to_owned());
            frames.push(self.page.frames.get(fid)?);
        }
        ids.sort_unstable();
        if ids.windows(2).any(|p| p[0] == p[1]) {
            return None;
        }
        if self.page.root != Some(frames.first()?.facts.id.as_str()) {
            return None;
        }
        let mut parents = vec![None; docs.len()];
        let mut owners = vec![];
        for (i, doc) in docs.iter().enumerate() {
            let nodes = &doc["nodes"];
            let names = array(nodes, "nodeName")?;
            let mut mapped = vec![None; names.len()];
            for (node, child) in sparse(&nodes["contentDocumentIndex"], names.len())? {
                if child == 0
                    || parents.get_mut(child)?.replace(i).is_some()
                    || frames.get(child)?.facts.parent_id.as_deref() != Some(&frames[i].facts.id)
                {
                    return None;
                }
                mapped[node] = Some(child);
            }
            owners.push(mapped);
        }
        let mut remap = vec![None; docs.len()];
        let mut kept = 0;
        for (i, frame) in frames.iter().enumerate() {
            let mut at = i;
            let mut depth = 0;
            let mut visible = !frame.class.protected;
            while at != 0 {
                depth += 1;
                if depth > docs.len() {
                    return None;
                }
                at = parents[at]?;
                visible &= !frames[at].class.protected;
            }
            if visible {
                remap[i] = Some(kept);
                kept += 1;
            }
        }
        let mut out = vec![];
        for (i, _) in remap.iter().enumerate().filter(|(_, to)| to.is_some()) {
            let mut d = docs[i].clone();
            if !keys(&d,"frameId nodes layout textBoxes documentURL? title? baseURL? contentLanguage? encodingName? publicId? systemId? scrollOffsetX? scrollOffsetY? contentWidth? contentHeight?"){return None}
            for field in [
                "frameId",
                "documentURL",
                "title",
                "baseURL",
                "contentLanguage",
                "encodingName",
                "publicId",
                "systemId",
            ] {
                if let Some(s) = d.get_mut(field) {
                    strings.remap(s)?
                }
            }
            let n = &mut d["nodes"];
            if !keys(n,"nodeName nodeType parentIndex nodeValue? attributes? backendNodeId? shadowRootType? textValue? inputValue? inputChecked? optionSelected? contentDocumentIndex? pseudoType? pseudoIdentifier? isClickable? currentSourceURL? originURL?"){return None}
            let names = array(n, "nodeName")?.to_owned();
            let count = names.len();
            if count == 0
                || array(n, "parentIndex")?.len() != count
                || array(n, "nodeType")?.len() != count
            {
                return None;
            }
            if let Some(attrs) = n.get("attributes") {
                if !attrs.as_array()?.iter().all(|a| {
                    a.as_array()
                        .is_some_and(|pairs| pairs.iter().all(|v| strings.read(v).is_some()))
                }) {
                    return None;
                }
            }
            let mut indices = vec![];
            let mut values = vec![];
            let mut masked = vec![false; count];
            for (j, name) in names.iter().enumerate() {
                let parent = n["parentIndex"].get(j)?;
                let typ = n["nodeType"].get(j)?.as_u64()?;
                if j == 0 {
                    if parent.as_i64() != Some(-1) || typ != 9 {
                        return None;
                    }
                } else if index(parent)? >= j || typ == 9 {
                    return None;
                }
                let owner = matches!(
                    strings.read(name)?.to_ascii_uppercase().as_str(),
                    "IFRAME" | "FRAME" | "PORTAL" | "FENCEDFRAME"
                );
                let child = owners[i][j];
                let f = if let Some(idx) = child {
                    if !owner {
                        return None;
                    }
                    if let Some(to) = remap[idx] {
                        indices.push(j);
                        values.push(to);
                    }
                    Some(frames[idx])
                } else if owner {
                    let backend = n["backendNodeId"].get(j)?.as_u64()?;
                    let receipt = self.facts["snapshotOwners"].get(backend.to_string())?;
                    let fid = receipt["frameId"].as_str()?;
                    let placed = self.page.frames.get(fid)?;
                    if !super::dispatch::same(self.facts, receipt, "sessionId")
                        || !super::dispatch::same(self.facts, receipt, "revision")
                        || super::dispatch::text(receipt, "loaderId").is_none()
                        || receipt["loaderId"].as_str() != placed.facts.loader_id.as_deref()
                        || placed.facts.parent_id.as_deref() != Some(&frames[i].facts.id)
                    {
                        return None;
                    }
                    Some(placed)
                } else {
                    None
                };
                if let Some(f) = f.filter(|p| p.class.protected) {
                    masked[j] = true;
                    let attrs = &mut n
                        .get_mut("attributes")?
                        .as_array_mut()?
                        .get_mut(j)?
                        .as_array_mut()?;
                    if attrs.len() % 2 != 0 {
                        return None;
                    }
                    for pair in attrs.as_chunks_mut::<2>().0 {
                        let key = strings.read(&pair[0])?.to_ascii_lowercase();
                        if matches!(key.as_str(), "src" | "srcdoc" | "name" | "title") {
                            pair[1] = Value::String(if key == "src" && !f.foreign_extension {
                                f.origin().into()
                            } else {
                                String::new()
                            });
                        }
                    }
                }
            }
            if n.get("contentDocumentIndex").is_some() {
                n["contentDocumentIndex"] = json!({"index":indices,"value":values});
            }
            strings.column(&mut n["nodeName"])?;
            if let Some(values) = n.get_mut("nodeValue") {
                if values.as_array()?.len() != count {
                    return None;
                }
                for (i, value) in values.as_array_mut()?.iter_mut().enumerate() {
                    if masked[i] && value.as_i64() != Some(-1) {
                        *value = strings.intern(String::new());
                    } else {
                        strings.remap(value)?;
                    }
                }
            }
            if let Some(attrs) = n.get_mut("attributes") {
                if attrs.as_array()?.len() != count {
                    return None;
                }
                for node in attrs.as_array_mut()? {
                    let pairs = node.as_array_mut()?;
                    if pairs.len() % 2 != 0 {
                        return None;
                    }
                    for s in pairs {
                        if let Some(replacement) = s.as_str() {
                            *s = strings.intern(replacement.to_owned())
                        } else {
                            strings.remap(s)?
                        }
                    }
                }
            }
            for key in [
                "shadowRootType",
                "textValue",
                "inputValue",
                "pseudoType",
                "pseudoIdentifier",
                "currentSourceURL",
                "originURL",
            ] {
                if let Some(rare) = n.get_mut(key) {
                    let pairs = sparse(rare, count)?;
                    let mut keys = vec![];
                    let mut vals = vec![];
                    for (j, k) in pairs {
                        if masked[j] {
                            continue;
                        }
                        let mut v = json!(k);
                        strings.remap(&mut v)?;
                        keys.push(j);
                        vals.push(v);
                    }
                    *rare = json!({"index":keys,"value":vals});
                }
            }
            let layout = &mut d["layout"];
            if !keys(layout,"nodeIndex styles bounds text stackingContexts paintOrders? offsetRects? scrollRects? clientRects? blendedBackgroundColors? textColorOpacities?"){return None}
            let loc = array(layout, "nodeIndex")?;
            let len = loc.len();
            if loc.iter().any(|v| index(v).is_none_or(|j| j >= count)) {
                return None;
            }
            for key in ["text", "blendedBackgroundColors"] {
                if let Some(col) = layout.get_mut(key) {
                    if col.as_array()?.len() != len {
                        return None;
                    }
                    strings.column(col)?
                }
            }
            if layout["styles"].as_array()?.len() != len {
                return None;
            }
            for list in layout["styles"].as_array_mut()? {
                strings.column(list)?
            }
            if !keys(&d["textBoxes"], "layoutIndex bounds start length")
                || array(&d["textBoxes"], "layoutIndex")?
                    .iter()
                    .any(|v| index(v).is_none_or(|j| j >= len))
            {
                return None;
            }
            out.push(d);
        }
        Some(json!({"documents":out,"strings":strings.values}))
    }
}
