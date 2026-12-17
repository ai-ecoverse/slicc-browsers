use super::page::{MeasuredPage, PageFacts, PageFrame, Partition, Placed, ReadPageFacts};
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

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct MeasuredReply {
    #[serde(rename = "observedGeneration")]
    pub observed_generation: Option<u64>,
    #[serde(rename = "backendError")]
    pub backend_error: Option<Value>,
    pub method: String,
    #[serde(default)]
    pub params: Value,
    #[serde(default)]
    pub result: Value,
    pub page: MeasuredPage,
    pub observed: Option<Observation>,
    #[serde(default)]
    pub addressed: Value,
}

#[derive(Debug, Serialize)]
#[serde(untagged)]
pub enum Projection {
    Reply(Reply),
    BackendError {
        #[serde(rename = "backendError")]
        backend_error: Value,
    },
}

impl From<ReplyFacts> for MeasuredReply {
    fn from(f: ReplyFacts) -> Self {
        Self {
            method: f.method,
            params: f.params,
            result: f.result,
            page: f.page.into(),
            observed: f.observed,
            ..Default::default()
        }
    }
}

impl From<ReadReplyFacts> for MeasuredReply {
    fn from(f: ReadReplyFacts) -> Self {
        Self {
            method: f.method,
            params: f.params,
            result: f.result,
            page: f.page.into(),
            observed: f.observed,
            ..Default::default()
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

pub(super) fn carrier(frame: &Value) -> PageFrame {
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
    release: bool,
}

impl Tree<'_, '_> {
    fn sealed(&self, placed: &Placed<'_>) -> bool {
        placed.class.sealed && !(self.release && placed.locked_ordinary)
    }

    fn root_sealed(&self) -> bool {
        self.page
            .root
            .and_then(|id| self.page.frames.get(id))
            .is_some_and(|root| self.sealed(root))
    }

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
        let mut out = if self.sealed(placed)
            && parent.is_none()
            && !f.url.is_empty()
            && f.url == self.engine.rules().error_page.url
        {
            let failed = f.unreachable_url.as_deref()?;
            if f.security_origin
                .as_deref()
                .is_some_and(|s| s != super::sealed::ERROR_ORIGIN)
                || !self.engine.error_root_matches(frame, id, loader, failed)
            {
                return None;
            }
            json!({"frame": {
                "id": id,
                "loaderId": loader,
                "url": f.url,
                "securityOrigin": super::sealed::ERROR_ORIGIN,
                "unreachableUrl": self.engine.failed_origin(failed)?
            }})
        } else if self.sealed(placed) {
            let url = if parent.is_none() {
                placed.origin()
            } else if f.url == self.engine.rules().error_page.url {
                &f.url
            } else {
                self.engine
                    .rules()
                    .inheriting
                    .iter()
                    .find(|known| {
                        known.eq_ignore_ascii_case(
                            f.url.split(['?', '#']).next().unwrap_or_default(),
                        )
                    })
                    .map_or("", String::as_str)
            };
            let mut safe = json!({"id":id,"loaderId":loader,"url":url,"securityOrigin":""});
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
            if ["url", "securityOrigin", "unreachableUrl"]
                .iter()
                .any(|k| frame.get(k).is_some_and(|v| !v.is_string()))
                || self.engine.carrier_protected(frame, Some(f))
            {
                return None;
            }
            let mut frame = frame.clone();
            if self.root_sealed()
                && parent
                    .and_then(|p| self.page.frames.get(p))
                    .is_some_and(|p| self.sealed(p) || p.class.protected || p.foreign_extension)
            {
                frame.as_object_mut()?.remove("name");
            }
            self.engine.redact_failed(&mut frame, Some(f));
            json!({"frame": frame})
        };
        if self.resources {
            out["resources"] = if placed.class.protected || self.sealed(placed) {
                json!([])
            } else {
                let mut kept = Vec::new();
                for resource in node.get("resources")?.as_array()? {
                    let url = resource.get("url")?.as_str()?;
                    let document = resource.get("type")?.as_str()? == "Document";
                    if self.engine.url(url)
                        || (document && self.documents.get(&(id, url)) == Some(&true))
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
    pub(super) fn carrier_protected(&self, raw: &Value, placed: Option<&PageFrame>) -> bool {
        let mut f = carrier(raw);
        self.apply_error_document(&mut f.url, &mut f.unreachable_url, placed);
        let c = self.document_class(&f, OriginRead::None);
        c.protected || c.sealed
    }

    pub(super) fn apply_error_document(
        &self,
        url: &mut String,
        failed: &mut Option<String>,
        placed: Option<&PageFrame>,
    ) {
        if let Some(p) = placed {
            if p.url == self.rules().error_page.url
                && p.unreachable_url.as_deref() == Some(url)
                && failed
                    .as_ref()
                    .is_none_or(|u| Some(u) == p.unreachable_url.as_ref())
            {
                url.clone_from(&p.url);
                failed.clone_from(&p.unreachable_url);
            }
        }
    }

    pub(super) fn redact_failed(&self, raw: &mut Value, placed: Option<&PageFrame>) -> bool {
        let reported = raw.get("unreachableUrl").and_then(Value::as_str);
        let known = placed
            .filter(|p| p.url == self.rules().error_page.url)
            .and_then(|p| p.unreachable_url.as_deref());
        let mut updates = Vec::new();
        for (key, url) in [
            ("unreachableUrl", reported),
            (
                "url",
                raw.get("url")
                    .and_then(Value::as_str)
                    .filter(|u| Some(*u) == reported || Some(*u) == known),
            ),
        ] {
            if let Some(url) = url {
                let c = self.url_class(url);
                let origin = c.origin.unwrap_or_default();
                if c.protected && origin != url {
                    updates.push((key, origin));
                }
            }
        }
        let changed = !updates.is_empty();
        for (k, s) in updates {
            raw[k] = Value::String(s)
        }
        changed
    }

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
            if n.get("resources")
                .and_then(Value::as_array)
                .is_some_and(|list| {
                    list.iter().any(|r| {
                        r.get("url")
                            .and_then(Value::as_str)
                            .is_none_or(|u| self.url(u))
                    })
                })
            {
                return true;
            }
            if let Some(children) = n.get("childFrames").and_then(Value::as_array) {
                nodes.extend(children);
            }
        }
        false
    }

    pub fn reply(&self, facts: ReplyFacts) -> Result<Reply, String> {
        self.measured_reply(facts.into())
    }
    pub fn reply_read(&self, facts: ReadReplyFacts) -> Result<Reply, String> {
        self.measured_reply(facts.into())
    }

    fn settlement_reply(&self, page: &Partition<'_>, f: &MeasuredReply) -> Option<bool> {
        super::dispatch::Proof {
            engine: self,
            page,
            facts: &f.addressed,
            revision: &f.page.revision,
        }
        .settlement(&f.method, &f.params, true, &f.page.evidence)
        .map(|valid| valid && f.observed.as_ref().is_some_and(|o| !o.revision.is_empty()))
    }

    pub fn project_reply(&self, mut facts: MeasuredReply) -> Result<Projection, String> {
        let Some(error) = facts.backend_error.take() else {
            return self.measured_reply(facts).map(Projection::Reply);
        };
        if !error.is_object()
            || !facts.result.is_null()
            || facts.method.is_empty()
            || !(facts.params.is_object() || facts.params.is_null())
        {
            return Err("invalid backend error envelope".into());
        }
        let page = self.partition(&facts.page, facts.addressed["documentLocked"] == true)?;
        let tool = self.client_tool(&facts.method, &facts.params);
        let coverage = tool && self.coverage_method(&facts.method);
        let admitted = || {
            matches!(
                super::dispatch::Proof {
                    engine: self,
                    page: &page,
                    facts: &facts.addressed,
                    revision: &facts.page.revision,
                }
                .client_command(&facts.method, &facts.params),
                super::dispatch::Command::Allow { .. }
            )
        };
        if page.protected_root()
            || super::dispatch::bool_at(&facts.addressed, "guardPrivate")
            || tool && !(coverage && admitted())
            || super::client_tools::private_reference(&facts.params, &facts.addressed)
            || super::client_tools::private_reference(&error, &facts.addressed)
            || self.settlement_reply(&page, &facts) == Some(false)
            || page.root_sealed()
            || self.retained_request(&facts.method, &facts.params, &facts.addressed)
            || page.mixed()
            || page.stale_positive(facts.observed_generation)
            || page.missing_placement()
            || facts.observed.as_ref().is_none_or(|o| {
                o.mixed
                    || o.revision.is_empty()
                    || Some(&o.revision) != facts.page.revision.as_ref()
            })
            || facts
                .addressed
                .get("visibility")
                .is_some_and(|v| v != "public")
        {
            return Ok(Projection::Reply(refuse("reply.unprojectable")));
        }
        if coverage {
            return Ok(match (error["code"].as_i64(), error["message"].as_str()) {
                (Some(code), Some(message)) => Projection::BackendError {
                    backend_error: json!({"code": code, "message": message}),
                },
                _ => Projection::Reply(refuse("reply.unprojectable")),
            });
        }
        Ok(Projection::BackendError {
            backend_error: error,
        })
    }
    pub fn measured_reply(&self, facts: MeasuredReply) -> Result<Reply, String> {
        if facts.method.is_empty()
            || !facts.result.is_object()
            || facts.backend_error.is_some()
            || !(facts.params.is_object() || facts.params.is_null())
        {
            return Err("invalid reply facts".into());
        }
        let page = self.partition(&facts.page, facts.addressed["documentLocked"] == true)?;
        let mixed = page.mixed();
        if page.stale_positive(facts.observed_generation)
            || (page.missing_placement()
                && matches!(
                    facts.method.as_str(),
                    "DOM.getDocument" | "DOM.getFlattenedDocument" | "DOMSnapshot.captureSnapshot"
                ))
        {
            return Ok(refuse("reply.unprojectable"));
        }
        let settlement = self.settlement_reply(&page, &facts);
        let root_sealed = page.root_sealed();
        let tree = matches!(
            facts.method.as_str(),
            "Page.getFrameTree" | "Page.getResourceTree"
        );
        let preload = super::sealed::preload(
            &facts.method,
            &facts.params,
            self.rules()
                .sealed_preload_sources
                .as_deref()
                .unwrap_or_default(),
        );
        if page.protected_root()
            || super::dispatch::bool_at(&facts.addressed, "guardPrivate")
            || super::client_tools::private_reference(&facts.params, &facts.addressed)
            || (!self.client_tool(&facts.method, &facts.params)
                && super::client_tools::private_reference(&facts.result, &facts.addressed))
            || facts
                .addressed
                .get("visibility")
                .is_some_and(|v| v != "public")
            || self.retained_request(&facts.method, &facts.params, &facts.addressed)
            || settlement.map_or_else(
                || {
                    self.sealed_refusal(
                        &page,
                        &facts.method,
                        &facts.params,
                        &facts.addressed,
                        &facts.page.revision,
                    )
                },
                |valid| !valid,
            )
        {
            return Ok(refuse("surface.protected"));
        }
        if facts.method == "Storage.getStorageKeyForFrame"
            && facts
                .result
                .get("storageKey")
                .and_then(Value::as_str)
                .is_none_or(|k| self.storage_key(k).protected)
        {
            return Ok(refuse("reply.unprojectable"));
        }
        if let Some(o) = &facts.observed {
            if (tree || o.mixed || mixed)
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
        if self.client_tool(&facts.method, &facts.params) {
            let projected = facts
                .observed
                .as_ref()
                .filter(|o| {
                    o.mixed == mixed
                        && !o.revision.is_empty()
                        && Some(&o.revision) == facts.page.revision.as_ref()
                })
                .and_then(|_| {
                    super::dispatch::Proof {
                        engine: self,
                        page: &page,
                        facts: &facts.addressed,
                        revision: &facts.page.revision,
                    }
                    .client_reply(&facts.method, &facts.params, &facts.result)
                });
            return Ok(projected.map_or_else(
                || refuse("reply.unprojectable"),
                |result| Reply::Result { result },
            ));
        }
        if settlement == Some(true) {
            return Ok(if facts.result.as_object().is_some_and(|r| r.is_empty()) {
                Reply::Result {
                    result: facts.result,
                }
            } else {
                refuse("reply.unprojectable")
            });
        }
        if root_sealed && !mixed && preload {
            let valid = facts.result.as_object().is_some_and(|r| {
                r.len() == 1 && nonempty(r.get("identifier").and_then(Value::as_str)).is_some()
            });
            return Ok(if valid {
                Reply::Result {
                    result: facts.result,
                }
            } else {
                refuse("reply.unprojectable")
            });
        }
        if let Some(filter) = super::sealed::reply_filter(&facts.method).filter(|_| root_sealed) {
            let proven = facts.method == "Fetch.disable"
                || !mixed
                || (facts.observed.is_some()
                    && matches!(
                        super::dispatch::Proof {
                            engine: self,
                            page: &page,
                            facts: &facts.addressed,
                            revision: &facts.page.revision
                        }
                        .admit(&facts.method, &facts.params),
                        super::Command::Allow {
                            reply_filter: Some(proved_filter)
                        } if proved_filter==filter
                    ));
            let shape = match filter {
                "networkRuleIds" => super::sealed::rule_ids(&facts.params, &facts.result),
                _ => facts
                    .result
                    .as_object()
                    .is_some_and(|reply| reply.is_empty()),
            };
            return Ok(if proven && shape {
                Reply::Result {
                    result: facts.result,
                }
            } else {
                refuse("reply.unprojectable")
            });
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
        if !mixed && facts.method.starts_with("CSS.") {
            return Ok(super::dispatch::Proof {
                engine: self,
                page: &page,
                facts: &facts.addressed,
                revision: &facts.page.revision,
            }
            .sheet_reply(&facts.params, &facts.result)
            .map_or_else(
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
                    release: facts.observed.is_some()
                        && facts
                            .addressed
                            .get("signInHold")
                            .is_none_or(|v| *v == false),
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
                let rects =
                    match page.mask(&facts.method, &facts.params, facts.result.get("metadata")) {
                        Ok(r) => r,
                        Err(reason) => return Ok(refuse(reason)),
                    };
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
            _ => super::dispatch::Proof {
                engine: self,
                page: &page,
                facts: &facts.addressed,
                revision: &facts.page.revision,
            }
            .deliver(&facts),
        };
        Ok(projected.map_or_else(
            || refuse("reply.unprojectable"),
            |result| Reply::Result { result },
        ))
    }
}
