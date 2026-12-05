use super::page::{MappedPage, MeasuredPage, PageFacts, PageFrame, Partition, ReadPageFacts};
use super::Engine;
use super::OriginRead;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Default, Debug, Deserialize, Serialize)]
pub struct Observation {
    pub revision: String,
    pub mixed: bool,
}

#[derive(Clone, Default, Debug, Deserialize, Serialize)]
pub struct IntervalObservation {
    #[serde(flatten)]
    pub observation: Observation,
    #[serde(rename = "failedChild")]
    pub failed_child: bool,
}

#[derive(Clone, Default, Debug, Deserialize, Serialize)]
pub struct MappedObservation {
    #[serde(flatten)]
    pub observation: Observation,
    #[serde(
        default,
        rename = "failedChild",
        deserialize_with = "present_bool",
        skip_serializing_if = "Option::is_none"
    )]
    pub failed_child: Option<bool>,
}

fn present_bool<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<bool>, D::Error> {
    bool::deserialize(d).map(Some)
}

impl From<IntervalObservation> for MappedObservation {
    fn from(o: IntervalObservation) -> Self {
        Self {
            observation: o.observation,
            failed_child: Some(o.failed_child),
        }
    }
}

impl Observation {
    pub fn with_failed_child(self, failed_child: bool) -> IntervalObservation {
        IntervalObservation {
            observation: self,
            failed_child,
        }
    }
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
pub struct ReplyEnvelope<O, P = MeasuredPage> {
    #[serde(rename = "observedGeneration")]
    pub observed_generation: Option<u64>,
    #[serde(rename = "backendError")]
    pub backend_error: Option<Value>,
    pub method: String,
    #[serde(default)]
    pub params: Value,
    #[serde(default)]
    pub result: Value,
    pub page: P,
    pub observed: Option<O>,
    #[serde(default)]
    pub addressed: Value,
}

pub type MeasuredReply = ReplyEnvelope<Observation>;
pub type IntervalReply = ReplyEnvelope<IntervalObservation>;
pub type MappedReply = ReplyEnvelope<MappedObservation, MappedPage>;
pub(super) type NormalizedReply = ReplyEnvelope<Observation, MappedPage>;

impl<O> ReplyEnvelope<O, MeasuredPage> {
    pub fn with_mapped_page(self) -> ReplyEnvelope<O, MappedPage> {
        ReplyEnvelope {
            observed_generation: self.observed_generation,
            backend_error: self.backend_error,
            method: self.method,
            params: self.params,
            result: self.result,
            page: self.page.into(),
            observed: self.observed,
            addressed: self.addressed,
        }
    }
}

impl<O, P> ReplyEnvelope<O, P> {
    pub fn map_observation<T>(self, f: impl FnOnce(O) -> T) -> ReplyEnvelope<T, P> {
        ReplyEnvelope {
            observed_generation: self.observed_generation,
            backend_error: self.backend_error,
            method: self.method,
            params: self.params,
            result: self.result,
            page: self.page,
            observed: self.observed.map(f),
            addressed: self.addressed,
        }
    }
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
        if self.page.below_failed_child(placed) {
            children.clear();
        }
        if placed.foreign_extension {
            for child in &mut children {
                child["frame"]["parentId"] = json!(parent?);
            }
            return Some(children);
        }
        let mut out = if placed.class.sealed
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
        } else if placed.class.sealed {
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
            if self.page.root_sealed()
                && parent
                    .and_then(|p| self.page.frames.get(p))
                    .is_some_and(|p| p.class.sealed || p.class.protected || p.foreign_extension)
            {
                frame.as_object_mut()?.remove("name");
            }
            self.engine.redact_failed(&mut frame, Some(f));
            json!({"frame": frame})
        };
        if self.resources {
            out["resources"] = if placed.class.protected || placed.class.sealed {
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
        addressed: &Value,
        revision: &Option<String>,
    ) -> Option<Value> {
        let proof = super::dispatch::Proof {
            engine: self,
            page,
            facts: addressed,
            revision,
        };
        if result.as_object()?.is_empty() {
            return Some(result);
        }
        let project = |info: &mut Value| -> Option<()> {
            if super::dispatch::text(info, "targetId").is_some_and(|id| page.failed_target(id)) {
                *info = page.failed_metadata(info)?;
                return Some(());
            }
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
        let considered = |info: &Value| {
            (!page.failed_child_present() || proof.visible_iframe(info))
                && super::dispatch::text(info, "targetId")
                    .is_none_or(|id| page.failed_target(id) || !page.covered_target(id))
        };
        if list {
            let infos = result.get_mut("targetInfos")?.as_array_mut()?;
            infos.retain(considered);
            for info in infos {
                project(info)?;
            }
        } else {
            let info = result.get_mut("targetInfo")?;
            if !considered(info) {
                return None;
            }
            project(info)?;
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
        self.measured_reply(facts.into())
    }
    pub fn reply_read(&self, facts: ReadReplyFacts) -> Result<Reply, String> {
        self.measured_reply(facts.into())
    }

    pub fn project_reply(&self, facts: MeasuredReply) -> Result<Projection, String> {
        self.project_observed(facts.with_mapped_page(), None)
    }
    pub fn project_interval_reply(&self, facts: IntervalReply) -> Result<Projection, String> {
        if facts.observed.is_none() {
            return Err("missing interval observation".into());
        }
        self.project_mapped_reply(facts.with_mapped_page().map_observation(Into::into))
    }
    pub fn project_mapped_reply(&self, facts: MappedReply) -> Result<Projection, String> {
        let failed = facts.observed.as_ref().and_then(|o| o.failed_child);
        self.project_observed(facts.map_observation(|o| o.observation), failed)
    }
    fn project_observed(
        &self,
        mut facts: NormalizedReply,
        failed: Option<bool>,
    ) -> Result<Projection, String> {
        let Some(error) = facts.backend_error.take() else {
            return self.measured_observed(facts, failed).map(Projection::Reply);
        };
        if !error.is_object()
            || !facts.result.is_null()
            || facts.method.is_empty()
            || !(facts.params.is_object() || facts.params.is_null())
        {
            return Err("invalid backend error envelope".into());
        }
        let mut page = self.partition(&facts.page, facts.addressed["documentLocked"] == true)?;
        page.unplaced_child = facts.addressed["unplacedChild"] == true;
        if let Some((scoped, addressed)) =
            page.ordinary_sibling_page(&facts.page, &facts.addressed, &facts.method)
        {
            if page.names_failed(&facts.params, 0) {
                return Ok(Projection::Reply(refuse("reply.unprojectable")));
            }
            return self.project_observed(
                NormalizedReply {
                    page: scoped,
                    addressed,
                    backend_error: Some(error),
                    ..facts
                },
                failed,
            );
        }
        if page.protected_root()
            || super::dispatch::bool_at(&facts.addressed, "guardPrivate")
            || self.client_tool(&facts.method, &facts.params)
            || page.hidden_session(&facts.addressed)
            || super::client_tools::private_reference(&facts.params, &facts.addressed)
            || super::client_tools::private_reference(&error, &facts.addressed)
            || page.root_sealed()
            || self.retained_request(&facts.method, &facts.params, &facts.addressed)
            || page.needs_projection()
            || (super::failed_child::interval_sensitive(&facts.method, &facts.params)
                && failed == Some(true))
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
        Ok(Projection::BackendError {
            backend_error: error,
        })
    }
    pub fn measured_reply(&self, facts: MeasuredReply) -> Result<Reply, String> {
        self.measured_observed(facts.with_mapped_page(), None)
    }
    pub(super) fn measured_observed(
        &self,
        facts: NormalizedReply,
        failed: Option<bool>,
    ) -> Result<Reply, String> {
        if facts.method.is_empty()
            || !facts.result.is_object()
            || facts.backend_error.is_some()
            || !(facts.params.is_object() || facts.params.is_null())
        {
            return Err("invalid reply facts".into());
        }
        let mut page = self.partition(&facts.page, facts.addressed["documentLocked"] == true)?;
        page.unplaced_child = facts.addressed["unplacedChild"] == true;
        let mixed = page.mixed();
        if page.conflicting_attach(
            &facts.method,
            &facts.params,
            &facts.addressed["attachTarget"],
        ) {
            return Ok(refuse("surface.protected"));
        }
        if let Some((scoped, addressed)) =
            page.ordinary_sibling_page(&facts.page, &facts.addressed, &facts.method)
        {
            if page.names_failed(&facts.params, 0) {
                return Ok(refuse("surface.protected"));
            }
            return self.measured_observed(
                NormalizedReply {
                    page: scoped,
                    addressed,
                    ..facts
                },
                failed,
            );
        }
        if let Some(scoped) = page.child_page(&facts.page, &facts.addressed) {
            let mut raw = facts.result.clone();
            if matches!(
                facts.method.as_str(),
                "Page.getFrameTree" | "Page.getResourceTree"
            ) {
                let Some(tree) = raw.get_mut("frameTree").and_then(Value::as_object_mut) else {
                    return Ok(refuse("reply.unprojectable"));
                };
                let Some(frame) = tree.get_mut("frame").and_then(Value::as_object_mut) else {
                    return Ok(refuse("reply.unprojectable"));
                };
                let placed = &page.frames[scoped.frames[0].measured.frame.id.as_str()];
                if frame
                    .get("parentId")
                    .is_some_and(|v| v.as_str() != placed.facts.parent_id.as_deref())
                {
                    return Ok(refuse("reply.unprojectable"));
                }
                frame.remove("parentId");
                tree.remove("childFrames");
                if facts.method == "Page.getResourceTree" {
                    tree.insert("resources".into(), json!([]));
                }
            }
            let projected = self.measured_observed(
                NormalizedReply {
                    page: scoped,
                    result: raw,
                    ..facts.clone()
                },
                failed,
            )?;
            if matches!(
                facts.method.as_str(),
                "Target.getTargets" | "Target.getTargetInfo"
            ) {
                if let Reply::Result { result } = projected {
                    return Ok(self
                        .target_metadata(
                            result,
                            facts.method == "Target.getTargets",
                            &page,
                            &facts.addressed,
                            &facts.page.revision,
                        )
                        .map_or_else(
                            || refuse("reply.unprojectable"),
                            |result| Reply::Result { result },
                        ));
                }
            }
            return Ok(projected);
        }
        if failed == Some(true)
            && super::failed_child::interval_sensitive(&facts.method, &facts.params)
            && !page.failed_child_present()
            && !(page.root_sealed() && super::sealed::metadata_filter(&facts.method).is_some())
        {
            return Ok(refuse("reply.unprojectable"));
        }
        if page.stale_positive(facts.observed_generation)
            || (page.missing_placement()
                && matches!(
                    facts.method.as_str(),
                    "DOM.getDocument" | "DOM.getFlattenedDocument" | "DOMSnapshot.captureSnapshot"
                ))
        {
            return Ok(refuse("reply.unprojectable"));
        }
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
            || page.hidden_session(&facts.addressed)
            || (matches!(
                facts.method.as_str(),
                "Target.attachToTarget" | "Target.getTargetInfo"
            ) && facts
                .params
                .get("targetId")
                .and_then(Value::as_str)
                .is_some_and(|id| page.covered_target(id) && !page.failed_target(id)))
            || (!self.client_tool(&facts.method, &facts.params)
                && super::client_tools::private_reference(&facts.result, &facts.addressed))
            || facts
                .addressed
                .get("visibility")
                .is_some_and(|v| v != "public")
            || self.retained_request(&facts.method, &facts.params, &facts.addressed)
            || self.sealed_refusal(
                &page,
                &facts.method,
                &facts.params,
                &facts.addressed,
                &facts.page.revision,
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
        if page.failed_child_present()
            && super::failed_child::interval_sensitive(&facts.method, &facts.params)
            && !(root_sealed && tree)
            && facts.observed.is_none()
        {
            return Ok(refuse("reply.unprojectable"));
        }
        if let Some(o) = &facts.observed {
            if (tree
                || o.mixed
                || mixed
                || (super::failed_child::interval_sensitive(&facts.method, &facts.params)
                    && (failed == Some(true) || page.failed_child_present())))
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
        let proof = super::dispatch::Proof {
            engine: self,
            page: &page,
            facts: &facts.addressed,
            revision: &facts.page.revision,
        };
        if page.failed_child_present()
            && facts.method == "DOM.resolveNode"
            && (facts.result["object"]["subtype"] != "node"
                || facts.result["object"]["type"] != "object")
        {
            return Ok(refuse("reply.unprojectable"));
        }
        if page.failed_child_present()
            && [
                &facts.result["result"],
                &facts.result["object"],
                &facts.result["exceptionDetails"]["exception"],
            ]
            .into_iter()
            .any(|v| {
                v["subtype"] == "node"
                    && super::dispatch::text(v, "objectId")
                        .and_then(|id| proof.handle(id))
                        .is_none_or(|h| h["subtype"] != "node")
            })
        {
            return Ok(refuse("reply.unprojectable"));
        }
        if let Some(decision) = proof
            .failed_child_command(&facts.method, &facts.params)
            .filter(|_| facts.method != "Page.screencastFrame")
        {
            match decision {
                super::Command::Refuse { .. } => return Ok(refuse("surface.protected")),
                super::Command::Allow { reply_filter: None } => {
                    return Ok(Reply::Result {
                        result: facts.result,
                    })
                }
                super::Command::Allow {
                    reply_filter: Some("guardedAttachment"),
                } => {
                    return Ok(if proof.attachment(&facts.params, &facts.result) {
                        let sid = &facts.result["sessionId"];
                        Reply::Result {
                            result: json!({"sessionId":sid}),
                        }
                    } else {
                        refuse("reply.unprojectable")
                    })
                }
                super::Command::Allow {
                    reply_filter: Some("ordinaryNodeAck"),
                } => {
                    let issued = &facts.addressed["dispatchedFileInputReceiver"];
                    let live = &facts.addressed["fileInputReceiver"];
                    let unchanged = issued == live && live.is_object();
                    return Ok(
                        if unchanged && facts.result.as_object().is_some_and(|v| v.is_empty()) {
                            Reply::Result {
                                result: facts.result,
                            }
                        } else {
                            refuse("reply.unprojectable")
                        },
                    );
                }
                super::Command::Allow {
                    reply_filter: Some("ordinaryNodeDescription"),
                } => {
                    let node = &facts.result["node"];
                    let Some(id) = node["backendNodeId"].as_u64().filter(|v| *v > 0) else {
                        return Ok(refuse("reply.unprojectable"));
                    };
                    let n = &facts.addressed["backendNodes"][id.to_string()];
                    let source = &facts.params;
                    let requested = source
                        .get("backendNodeId")
                        .or_else(|| {
                            source
                                .get("nodeId")
                                .and_then(Value::as_u64)
                                .and_then(|key| {
                                    facts.addressed["nodes"][key.to_string()].get("backendNodeId")
                                })
                        })
                        .or_else(|| {
                            super::dispatch::text(source, "objectId").and_then(|key| {
                                facts.addressed["objects"][key].get("backendNodeId")
                            })
                        });
                    if requested.and_then(Value::as_u64) != Some(id) || proof.owner(n).is_none() {
                        return Ok(refuse("reply.unprojectable"));
                    }
                    let mut safe = json!({"backendNodeId":id});
                    for k in [
                        "nodeId",
                        "nodeType",
                        "nodeName",
                        "localName",
                        "nodeValue",
                        "attributes",
                        "childNodeCount",
                    ] {
                        if let Some(v) = node.get(k) {
                            safe[k] = v.clone();
                        }
                    }
                    return Ok(Reply::Result {
                        result: json!({"node":safe}),
                    });
                }
                super::Command::Allow {
                    reply_filter: Some("world"),
                } => {
                    return Ok(facts.result["executionContextId"]
                        .as_u64()
                        .filter(|v| *v > 0)
                        .map_or_else(
                            || refuse("reply.unprojectable"),
                            |id| Reply::Result {
                                result: json!({"executionContextId":id}),
                            },
                        ))
                }
                super::Command::Allow {
                    reply_filter: Some("ownedResource"),
                } => {
                    let owner = &facts.addressed["resource"];
                    let dispatched = &facts.addressed["dispatchedResource"];
                    if ![
                        "sessionId",
                        "revision",
                        "frameId",
                        "loaderId",
                        "requestId",
                        "url",
                    ]
                    .iter()
                    .all(|k| super::dispatch::same(owner, dispatched, k))
                    {
                        return Ok(refuse("reply.unprojectable"));
                    }
                    let expected = &owner["verifiedResult"];
                    return Ok(
                        if expected.is_object()
                            && expected == &facts.result
                            && (if facts.method == "Page.getResourceContent" {
                                super::dispatch::keys(expected, "content base64Encoded")
                                    && expected["content"].is_string()
                                    && expected["base64Encoded"].is_boolean()
                            } else {
                                super::dispatch::keys(expected, "result")
                                    && expected["result"].is_array()
                            })
                        {
                            Reply::Result {
                                result: facts.result,
                            }
                        } else {
                            refuse("reply.unprojectable")
                        },
                    );
                }
                super::Command::Allow {
                    reply_filter: Some("headlessAck"),
                } => {
                    return Ok(facts.result["hasDamage"]
                        .as_bool()
                        .filter(|_| facts.result.get("screenshotData").is_none())
                        .map_or_else(
                            || refuse("reply.unprojectable"),
                            |d| Reply::Result {
                                result: json!({"hasDamage":d}),
                            },
                        ))
                }
                super::Command::Allow {
                    reply_filter: Some("rootProperties"),
                } => {
                    let mut result = facts.result.clone();
                    if !result["result"].is_array() {
                        return Ok(refuse("reply.unprojectable"));
                    }
                    for key in ["result", "internalProperties", "privateProperties"] {
                        if let Some(items) = result.get_mut(key) {
                            let Some(list) = items.as_array_mut() else {
                                return Ok(refuse("reply.unprojectable"));
                            };
                            list.retain(|item| {
                                ["value", "get", "set", "symbol"].iter().all(|k| {
                                    item[*k]["objectId"]
                                        .as_str()
                                        .is_none_or(|id| proof.handle(id).is_some())
                                })
                            });
                        }
                    }
                    return Ok(Reply::Result { result });
                }
                super::Command::Allow {
                    reply_filter: Some("ordinaryNodes"),
                } => {
                    let safe = |v: &Value| v.as_i64() == Some(0) || proof.ordinary_node(v);
                    let valid = if facts.method == "DOM.querySelector" {
                        super::dispatch::keys(&facts.result, "nodeId")
                            && safe(&facts.result["nodeId"])
                    } else {
                        super::dispatch::keys(&facts.result, "nodeIds")
                            && facts.result["nodeIds"]
                                .as_array()
                                .is_some_and(|v| v.iter().all(safe))
                    };
                    return Ok(if valid {
                        Reply::Result {
                            result: facts.result,
                        }
                    } else {
                        refuse("reply.unprojectable")
                    });
                }
                super::Command::Allow {
                    reply_filter: Some(f),
                } if !super::failed_child::interval_sensitive(&facts.method, &facts.params)
                    && !matches!(f, "targetInfo" | "targetInfos") =>
                {
                    return Ok(proof.deliver(&facts).map_or_else(
                        || refuse("reply.unprojectable"),
                        |result| Reply::Result { result },
                    ))
                }
                _ => {}
            }
        }
        if ((!mixed && root_sealed)
            || (page.failed_child_present() && (!mixed || facts.addressed["level"] == "browser")))
            && matches!(
                facts.method.as_str(),
                "Target.getTargetInfo" | "Target.getTargets"
            )
        {
            return Ok(self
                .target_metadata(
                    facts.result,
                    facts.method == "Target.getTargets",
                    &page,
                    &facts.addressed,
                    &facts.page.revision,
                )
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
            && !(page.failed_child_present()
                && super::failed_child::interval_sensitive(&facts.method, &facts.params))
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
            | "Page.screencastFrame"
            | "HeadlessExperimental.beginFrame" => {
                if page.failed_child_present()
                    && !super::dispatch::bool_at(&facts.addressed, "captureBlanking")
                {
                    return Ok(refuse("resource.protected"));
                }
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
                    "HeadlessExperimental.beginFrame" => {
                        facts.result["screenshotData"].is_string()
                            && facts.result["hasDamage"].is_boolean()
                            && page.viewport.is_some_and(|v| {
                                let size = &facts.addressed["raster"];
                                size["width"].as_u64().is_some_and(|n| {
                                    n > 0 && n as f64 == (v.width * v.device_scale_factor).round()
                                }) && size["height"].as_u64().is_some_and(|n| {
                                    n > 0 && n as f64 == (v.height * v.device_scale_factor).round()
                                })
                            })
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
