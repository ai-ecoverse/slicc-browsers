use super::page::{Capture, PageFacts, PageFrame, Partition};
use super::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Observation {
    pub revision: String,
    pub mixed: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct ReplyFacts {
    pub method: String,
    #[serde(default)]
    pub params: Value,
    pub result: Value,
    pub page: PageFacts,
    pub observed: Option<Observation>,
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
        let mut out = if placed.class.protected {
            json!({"frame": {"id": id, "parentId": parent?, "loaderId": loader, "url": placed.origin(), "securityOrigin": placed.origin()}})
        } else {
            let carrier = carrier(frame);
            if ["url", "securityOrigin", "unreachableUrl"]
                .iter()
                .any(|k| frame.get(k).is_some_and(|v| !v.is_string()))
                || self.engine.document_class(&carrier).protected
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
            out["resources"] = if placed.class.protected {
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
    fn tree_reports_protected(&self, result: &Value) -> bool {
        let mut nodes: Vec<_> = result.get("frameTree").into_iter().collect();
        while let Some(n) = nodes.pop() {
            if let Some(frame) = n.get("frame") {
                if self.document_class(&carrier(frame)).protected {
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
        if facts.method.is_empty()
            || !facts.result.is_object()
            || !(facts.params.is_object() || facts.params.is_null())
        {
            return Err("invalid reply facts".into());
        }
        let page = self.partition(&facts.page)?;
        let mixed = page.mixed();
        if page.protected_root() {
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
        if !mixed {
            if matches!(
                facts.method.as_str(),
                "Page.getFrameTree" | "Page.getResourceTree"
            ) && self.tree_reports_protected(&facts.result)
            {
                return Ok(refuse("reply.unprojectable"));
            }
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
                                .or_default() |= placed.class.protected;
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
                let method = if facts.method == "Page.screencastFrame" {
                    "Page.startScreencast"
                } else {
                    &facts.method
                };
                let ext = &self.rules().extension_frames;
                let foreign = || page.frames.values().filter(|p| p.foreign_extension);
                if super::has(&ext.while_present, method) && foreign().next().is_some() {
                    return Ok(refuse("extension.present"));
                }
                if super::has(&ext.when_shown, method)
                    && foreign().any(|p| p.facts.shown != Some(false))
                {
                    return Ok(refuse("extension.shown"));
                }
                let mut rects = vec![];
                for p in page
                    .frames
                    .values()
                    .filter(|p| !p.foreign_extension && p.capture() == Capture::Blank)
                {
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
