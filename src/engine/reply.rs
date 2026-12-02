use super::page::{Capture, PageFacts, PageFrame, Partition, ReadPageFacts};
use super::Engine;
use super::OriginRead;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Observation {
    pub revision: String,
    pub mixed: bool,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct ReplyFacts {
    pub method: String,
    #[serde(default)]
    pub params: Value,
    pub result: Value,
    pub page: PageFacts,
    pub observed: Option<Observation>,
}

impl ReplyFacts {
    pub fn new(method: impl Into<String>, result: Value, page: PageFacts) -> Self {
        Self {
            method: method.into(),
            result,
            page,
            ..Self::default()
        }
    }
}
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct ReadReplyFacts {
    pub method: String,
    #[serde(default)]
    pub params: Value,
    pub result: Value,
    pub page: ReadPageFacts,
    pub observed: Option<Observation>,
}
impl From<ReplyFacts> for ReadReplyFacts {
    fn from(f: ReplyFacts) -> Self {
        Self {
            method: f.method,
            params: f.params,
            result: f.result,
            page: f.page.into(),
            observed: f.observed,
        }
    }
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(untagged)]
pub enum Reply {
    Result { result: Value },
    Refuse { action: Refuse, reason: String },
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Refuse {
    Refuse,
}

fn refuse(reason: &str) -> Reply {
    Reply::Refuse {
        action: Refuse::Refuse,
        reason: reason.into(),
    }
}

fn nonempty(value: Option<&str>) -> Option<&str> {
    value.filter(|s| !s.is_empty())
}

fn carrier(frame: &Value) -> PageFrame {
    let text = |k: &str| frame.get(k).and_then(Value::as_str).map(str::to_owned);
    PageFrame {
        url: text("url").unwrap_or_default(),
        security_origin: text("securityOrigin"),
        unreachable_url: text("unreachableUrl"),
        ..PageFrame::default()
    }
}

struct Tree<'a, 'b> {
    engine: &'a Engine,
    page: &'a Partition<'b>,
    resources: bool,
    documents: BTreeMap<(&'b str, &'b str), bool>,
    seen: BTreeSet<String>,
}

impl Tree<'_, '_> {
    fn project(&mut self, node: &Value, parent: Option<&str>, depth: usize) -> Option<Vec<Value>> {
        if depth > 100
            || node
                .as_object()?
                .keys()
                .any(|k| !matches!(k.as_str(), "frame" | "resources" | "childFrames"))
        {
            return None;
        }
        let frame = node.get("frame")?;
        let id = frame.get("id")?.as_str()?;
        let placed = self.page.frames.get(id)?;
        let f = placed.facts;
        let loader = nonempty(frame.get("loaderId")?.as_str())?;
        if Some(loader) != f.loader_id.as_deref()
            || !self.seen.insert(id.to_owned())
            || f.parent_id.as_deref() != parent
            || frame.get("parentId").map(Value::as_str) != parent.map(Some)
            || (parent.is_none() && self.page.root != Some(id))
        {
            return None;
        }
        let mut children = Vec::new();
        if let Some(raw) = node.get("childFrames") {
            for child in raw.as_array()? {
                children.extend(self.project(child, Some(id), depth + 1)?);
            }
        }
        if placed.foreign_extension {
            for child in &mut children {
                child["frame"]["parentId"] = json!(parent?);
            }
            return Some(children);
        }
        let mut out = if placed.class.sealed {
            let mut safe = json!({"id":id,"loaderId":loader,"url":f.url,"securityOrigin":""});
            if let Some(parent) = parent {
                safe["parentId"] = json!(parent);
            }
            if f.unreachable_url.is_some() {
                safe["unreachableUrl"] = json!(placed.origin());
            }
            json!({"frame":safe})
        } else if placed.class.protected {
            json!({"frame": {"id": id, "parentId": parent?, "loaderId": loader, "url": placed.origin(), "securityOrigin": placed.origin()}})
        } else {
            let carrier = carrier(frame);
            if ["url", "securityOrigin", "unreachableUrl"]
                .iter()
                .any(|k| frame.get(k).is_some_and(|v| !v.is_string()))
                || {
                    let c = self.engine.document_class(&carrier, OriginRead::None);
                    c.protected || c.sealed
                }
            {
                return None;
            }
            let mut frame = frame.clone();
            if let Some(url) = &carrier.unreachable_url {
                let failed = self.engine.url_class(url);
                if failed.protected {
                    frame["unreachableUrl"] = json!(failed.origin.unwrap_or_default());
                }
            }
            json!({"frame": frame})
        };
        if self.resources {
            out["resources"] = if placed.class.protected || placed.class.sealed {
                json!([])
            } else {
                let mut kept = Vec::new();
                for resource in node.get("resources")?.as_array()? {
                    let url = resource.get("url")?.as_str()?;
                    if resource.get("type")?.as_str()? == "Document"
                        && self
                            .documents
                            .get(&(id, url))
                            .copied()
                            .unwrap_or_else(|| self.engine.url(url))
                    {
                        continue;
                    }
                    kept.push(resource.clone());
                }
                Value::Array(kept)
            };
        }
        if !children.is_empty() || node.get("childFrames").is_some() {
            out["childFrames"] = Value::Array(children);
        }
        Some(vec![out])
    }
}

impl Engine {
    pub(super) fn extension_refusal(
        &self,
        page: &Partition<'_>,
        method: &str,
    ) -> Option<&'static str> {
        let method = if method == "Page.screencastFrame" {
            "Page.startScreencast"
        } else {
            method
        };
        let rules = &self.rules().extension_frames;
        let mut foreign = page.frames.values().filter(|p| p.foreign_extension);
        if super::has(&rules.while_present, method) && foreign.clone().next().is_some() {
            Some("extension.present")
        } else if super::has(&rules.when_shown, method)
            && foreign.any(|p| p.facts.shown != Some(false))
        {
            Some("extension.shown")
        } else {
            None
        }
    }

    fn history(&self, mut result: Value, sealed_origin: Option<&str>) -> Option<Value> {
        let current = usize::try_from(result.get("currentIndex")?.as_u64()?).ok()?;
        let entries = result.get_mut("entries")?.as_array_mut()?;
        if current >= entries.len() {
            return None;
        }
        for (index, entry) in entries.iter_mut().enumerate() {
            let fields = entry.as_object_mut()?;
            let url = self.url_class(fields.get("url")?.as_str()?);
            let typed = match fields.get("userTypedURL") {
                Some(v) => Some(self.url_class(v.as_str()?)),
                None => None,
            };
            let origin = sealed_origin
                .filter(|_| index == current)
                .or_else(|| {
                    url.protected
                        .then_some(url.origin.as_deref().unwrap_or_default())
                })
                .or_else(|| {
                    typed
                        .as_ref()
                        .filter(|c| c.protected)
                        .map(|c| c.origin.as_deref().unwrap_or_default())
                });
            if let Some(origin) = origin {
                fields.insert("url".into(), json!(origin));
                if fields.contains_key("userTypedURL") {
                    fields.insert("userTypedURL".into(), json!(origin));
                }
                fields.insert("title".into(), json!(""));
            }
        }
        Some(result)
    }

    fn target_metadata(
        &self,
        mut result: Value,
        list: bool,
        page: &Partition<'_>,
    ) -> Option<Value> {
        if result.as_object()?.is_empty() {
            return Some(result);
        }
        let project = |info: &mut Value| -> Option<()> {
            let fields = info.as_object_mut()?;
            let id = nonempty(fields.get("targetId")?.as_str())?;
            let class = self.url_class(fields.get("url")?.as_str()?);
            let origin = page
                .frames
                .get(id)
                .filter(|placed| placed.class.sealed)
                .map(|placed| placed.origin())
                .or_else(|| {
                    class
                        .protected
                        .then_some(class.origin.as_deref().unwrap_or_default())
                });
            if let Some(origin) = origin {
                fields.insert("url".into(), json!(origin));
                fields.insert("title".into(), json!(origin));
            }
            Some(())
        };
        if list {
            for info in result.get_mut("targetInfos")?.as_array_mut()? {
                project(info)?;
            }
        } else {
            project(result.get_mut("targetInfo")?)?;
        }
        Some(result)
    }

    fn tree_needs_projection(&self, result: &Value) -> bool {
        let mut nodes: Vec<_> = result.get("frameTree").into_iter().collect();
        while let Some(n) = nodes.pop() {
            if let Some(frame) = n.get("frame") {
                if self
                    .document_class(&carrier(frame), OriginRead::None)
                    .protected
                    || frame
                        .get("unreachableUrl")
                        .and_then(Value::as_str)
                        .is_some_and(|u| self.url(u))
                {
                    return true;
                }
            }
            if let Some(children) = n.get("childFrames").and_then(Value::as_array) {
                nodes.extend(children);
            }
        }
        false
    }

    pub fn reply(&self, facts: ReplyFacts) -> Result<Reply, String> {
        self.reply_read(facts.into())
    }
    pub fn reply_read(&self, facts: ReadReplyFacts) -> Result<Reply, String> {
        if facts.method.is_empty()
            || !facts.result.is_object()
            || !(facts.params.is_object() || facts.params.is_null())
        {
            return Err("invalid reply facts".into());
        }
        let page = self.partition(facts.page.frames.iter().map(|f| (&f.frame, f.origin_read)))?;
        let mixed = page.mixed();
        let addressed = facts
            .params
            .get("frameId")
            .and_then(Value::as_str)
            .or(page.root)
            .and_then(|id| page.frames.get(id));
        let root_sealed = page
            .root
            .and_then(|id| page.frames.get(id))
            .is_some_and(|p| p.class.sealed);
        let tree = matches!(
            facts.method.as_str(),
            "Page.getFrameTree" | "Page.getResourceTree"
        );
        if page.protected_root()
            || (!tree
                && (root_sealed || addressed.is_some_and(|p| p.class.sealed))
                && !super::has(
                    self.rules().sealed_allowed.as_deref().unwrap_or_default(),
                    &facts.method,
                ))
        {
            return Ok(refuse("surface.protected"));
        }
        if let Some(o) = &facts.observed {
            if (o.mixed || mixed)
                && (o.mixed != mixed
                    || o.revision.is_empty()
                    || Some(&o.revision) != facts.page.revision.as_ref())
            {
                return Ok(refuse("reply.unprojectable"));
            }
        }
        if let Some(key) = self.extension_refusal(&page, &facts.method) {
            return Ok(refuse(key));
        }
        if !mixed
            && root_sealed
            && matches!(
                facts.method.as_str(),
                "Target.getTargetInfo" | "Target.getTargets"
            )
        {
            return Ok(self
                .target_metadata(facts.result, facts.method == "Target.getTargets", &page)
                .map_or_else(
                    || refuse("reply.unprojectable"),
                    |result| Reply::Result { result },
                ));
        }
        if !mixed && facts.method == "Page.getNavigationHistory" {
            let origin = page
                .root
                .and_then(|id| page.frames.get(id))
                .filter(|p| p.class.sealed)
                .map(|p| p.origin());
            return Ok(self.history(facts.result, origin).map_or_else(
                || refuse("reply.unprojectable"),
                |result| Reply::Result { result },
            ));
        }
        if !mixed
            && !(tree
                && (page
                    .frames
                    .values()
                    .any(|f| f.foreign_extension || f.class.sealed)
                    || self.tree_needs_projection(&facts.result)))
        {
            return Ok(Reply::Result {
                result: facts.result,
            });
        }
        let projected = match facts.method.as_str() {
            "Page.getFrameTree" | "Page.getResourceTree" => {
                let mut documents = BTreeMap::new();
                let resources = facts.method == "Page.getResourceTree";
                if resources {
                    for placed in page.frames.values() {
                        if let Some(id) = placed.facts.parent_id.as_deref() {
                            *documents
                                .entry((id, placed.facts.url.as_str()))
                                .or_default() |= placed.class.protected || placed.class.sealed;
                        }
                    }
                }
                let mut tree = Tree {
                    engine: self,
                    page: &page,
                    resources,
                    documents,
                    seen: BTreeSet::new(),
                };
                facts
                    .result
                    .get("frameTree")
                    .and_then(|v| tree.project(v, None, 0))
                    .and_then(|mut nodes| nodes.pop())
                    .map(|frame_tree| json!({"frameTree":frame_tree}))
            }
            "Page.captureScreenshot"
            | "Page.printToPDF"
            | "Page.startScreencast"
            | "Page.screencastFrame" => {
                let mut rects = vec![];
                for p in page
                    .frames
                    .values()
                    .filter(|p| !p.foreign_extension && p.capture() == Capture::Blank)
                {
                    if facts.method == "Page.printToPDF" {
                        return Ok(refuse("resource.protected"));
                    }
                    let Some(rect) = p.facts.bounds.as_ref().filter(|r| r.valid()) else {
                        return Ok(refuse("reply.unprojectable"));
                    };
                    if rect.width > 0.0 && rect.height > 0.0 {
                        rects.push(rect);
                    }
                }
                let measured = match facts.method.as_str() {
                    "Page.startScreencast" => {
                        facts.result.as_object().is_some_and(|o| o.is_empty())
                    }
                    "Page.printToPDF" => {
                        facts.result["data"].is_string() || facts.result["stream"].is_string()
                    }
                    _ => facts.result["data"].is_string(),
                };
                (measured && facts.observed.is_some()).then(|| json!({"rects":rects}))
            }
            _ => None,
        };
        Ok(projected.map_or_else(
            || refuse("reply.unprojectable"),
            |result| Reply::Result { result },
        ))
    }
}
