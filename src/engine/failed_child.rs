use super::dispatch::{keys, same, text, Command, Proof};
use super::page::{MappedPage, Partition, Placed};
use serde_json::{json, Value};

pub(super) fn structured_read(method: &str) -> bool {
    matches!(
        method,
        "Page.captureSnapshot"
            | "DOM.getDocument"
            | "DOM.getFlattenedDocument"
            | "DOMSnapshot.captureSnapshot"
            | "Accessibility.getFullAXTree"
            | "Accessibility.getRootAXNode"
            | "Page.getFrameTree"
            | "Page.getResourceTree"
    )
}

pub(super) fn pixels(method: &str) -> bool {
    matches!(
        method,
        "Page.captureScreenshot"
            | "Page.printToPDF"
            | "Page.startScreencast"
            | "Page.screencastFrame"
            | "HeadlessExperimental.beginFrame"
    )
}

pub(super) fn interval_sensitive(method: &str, params: &Value) -> bool {
    (method == "DOM.setFileInputFiles"
        && params.get("objectId").is_some()
        && params.get("backendNodeId").is_some())
        || structured_read(method)
        || pixels(method)
        || matches!(
            method,
            "Target.getTargets"
                | "Target.getTargetInfo"
                | "Target.attachToTarget"
                | "DOM.querySelector"
                | "DOM.querySelectorAll"
                | "DOM.describeNode"
                | "DOM.getContentQuads"
                | "DOM.getBoxModel"
                | "DOM.resolveNode"
                | "DOM.getOuterHTML"
                | "Page.getResourceContent"
                | "Page.searchInResource"
                | "Runtime.getProperties"
        )
}

impl Partition<'_> {
    pub(super) fn mapped_target(&self, id: &str) -> Option<&Placed<'_>> {
        self.frames.values().find(|p| p.target_id == Some(id))
    }
    pub(super) fn target_frame(&self, id: &str) -> Option<&Placed<'_>> {
        self.mapped_target(id)
            .or_else(|| self.frames.get(id).filter(|p| p.target_id.is_none()))
    }
    pub(super) fn conflicting_attach(&self, method: &str, params: &Value, receipt: &Value) -> bool {
        if method != "Target.attachToTarget" || !self.failed_child_present() {
            return false;
        }
        let Some(id) = text(params, "targetId") else {
            return true;
        };
        let target = self.mapped_target(id);
        if let Some(f) = target {
            if !self.ordinary_path(f)
                || self.below_failed_child(f)
                || text(receipt, "type").is_some_and(|t| {
                    t != if f.facts.parent_id.is_some() {
                        "iframe"
                    } else {
                        "page"
                    }
                })
                || text(receipt, "frameId").is_some_and(|frame| frame != f.facts.id)
                || text(receipt, "loaderId")
                    .is_some_and(|loader| Some(loader) != f.facts.loader_id.as_deref())
            {
                return true;
            }
        } else if self.frames.contains_key(id) {
            return true;
        }
        text(receipt, "frameId")
            .and_then(|frame| self.frames.get(frame))
            .is_some_and(|f| f.target_id != Some(id))
    }
    pub(super) fn covered_target(&self, id: &str) -> bool {
        self.target_frame(id)
            .is_some_and(|f| self.below_failed_child(f))
    }
    pub(super) fn names_failed(&self, value: &Value, depth: u8) -> bool {
        if depth > 64 {
            return true;
        }
        match value {
            Value::Object(map) => map.iter().any(|(k, v)| match (k.as_str(), v.as_str()) {
                ("frameId" | "parentFrameId", Some(id)) => self.hidden_child_id(id),
                ("targetId", Some(id)) => self.covered_target(id),
                _ => self.names_failed(v, depth + 1),
            }),
            Value::Array(items) => items.iter().any(|v| self.names_failed(v, depth + 1)),
            _ => false,
        }
    }
    fn within<'a>(&'a self, mut id: &'a str, root: &str) -> bool {
        loop {
            if id == root {
                return true;
            }
            let Some(parent) = self
                .frames
                .get(id)
                .and_then(|p| p.facts.parent_id.as_deref())
            else {
                return false;
            };
            id = parent;
        }
    }
    pub(super) fn ordinary_child_owner(
        &self,
        facts: &Value,
        revision: &Option<String>,
    ) -> Option<&str> {
        let owner = &facts["frame"];
        let id = text(owner, "frameId")?;
        let placed = self.frames.get(id)?;
        let mut current = Some(placed);
        while let Some(p) = current {
            if p.class.protected || p.class.sealed {
                return None;
            }
            if Some(p.facts.id.as_str()) == self.root {
                break;
            }
            current = Some(self.frames.get(p.facts.parent_id.as_deref()?)?);
        }
        (facts["level"] == "child"
            && placed.facts.parent_id.is_some()
            && text(facts, "targetId") == Some(placed.target_id.unwrap_or(id))
            && facts["visibility"] == "public"
            && same(owner, facts, "revision")
            && same(owner, facts, "sessionId")
            && text(facts, "revision") == revision.as_deref()
            && text(owner, "loaderId").is_some()
            && text(owner, "loaderId") == placed.facts.loader_id.as_deref()
            && facts["boundFrames"].as_array()?.iter().any(|v| v == id))
        .then_some(placed.facts.id.as_str())
    }
    pub(super) fn ordinary_sibling_page(
        &self,
        page: &MappedPage,
        facts: &Value,
        method: &str,
    ) -> Option<(MappedPage, Value)> {
        if !self.failed_child_present()
            || self.protected_root()
            || self.root_sealed()
            || self.missing_placement()
            || facts["level"] != "child"
            || matches!(
                method,
                "Target.getTargets" | "Target.getTargetInfo" | "Target.attachToTarget"
            )
        {
            return None;
        }
        let id = self.ordinary_child_owner(facts, &page.revision)?;
        let mut result = page.clone();
        result
            .frames
            .retain(|f| self.within(&f.measured.frame.id, id));
        let root = result
            .frames
            .iter_mut()
            .find(|f| f.measured.frame.id == id)?;
        root.measured.frame.parent_id = None;
        root.measured.frame.kind = None;
        let mut scoped = facts.clone();
        scoped["level"] = json!("page");
        Some((result, scoped))
    }
    pub(super) fn failed_target(&self, id: &str) -> bool {
        self.target_frame(id).is_some_and(|f| f.failed_child)
    }

    pub(super) fn child_page(&self, page: &MappedPage, facts: &Value) -> Option<MappedPage> {
        if !self.hidden_session(facts) || self.protected_root() || self.missing_placement() {
            return None;
        }
        let owner = &facts["frame"];
        let id = text(owner, "frameId")?;
        let p = self.frames.get(id)?;
        if !p.failed_child
            || !self.matches_ancestry(p, &Value::Null)
            || text(facts, "targetId") != Some(p.target_id.unwrap_or(id))
            || facts["visibility"] != "public"
            || !same(owner, facts, "sessionId")
            || !same(owner, facts, "revision")
            || text(facts, "revision") != page.revision.as_deref()
            || text(owner, "loaderId").is_none()
            || text(owner, "loaderId") != p.facts.loader_id.as_deref()
            || !facts["boundFrames"].as_array()?.iter().any(|v| v == id)
        {
            return None;
        }
        let mut root = page
            .frames
            .iter()
            .find(|f| f.measured.frame.id == id)?
            .clone();
        root.measured.frame.parent_id = None;
        root.measured.frame.kind = None;
        Some(MappedPage {
            frames: vec![root],
            revision: page.revision.clone(),
            protected_generation: page.protected_generation,
            ..Default::default()
        })
    }

    pub(super) fn failed_metadata(&self, info: &Value) -> Option<Value> {
        let id = text(info, "targetId")?;
        let p = self.target_frame(id)?;
        if !p.failed_child || info["type"] != "iframe" {
            return None;
        }
        let mut safe = json!({"targetId":id,"type":"iframe","url":p.origin(),"title":p.origin()});
        if let Some(attached) = info["attached"].as_bool() {
            safe["attached"] = json!(attached);
        }
        if let Some(context) = text(info, "browserContextId") {
            safe["browserContextId"] = json!(context);
        }
        Some(safe)
    }
}

impl Proof<'_, '_> {
    pub(super) fn stock_runtime(&self, method: &str, p: &Value) -> Option<Command> {
        if !self.page.failed_child_present()
            || self.page.root_sealed()
            || self.page.mixed()
            || !self.current()
            || !self.root()
            || !self.realm()
            || self.facts["realm"]["frameId"] != self.facts["frame"]["frameId"]
        {
            return None;
        }
        let realm = &self.facts["realm"];
        let selected=match method {
            "Runtime.evaluate" => p.get("contextId").is_some_and(|v|v==&realm["id"]) && p.get("uniqueContextId").is_none() && p["expression"].is_string() && p.get("includeCommandLineAPI").is_none_or(|v|v==false) && keys(p,"expression contextId returnByValue? generatePreview? silent? awaitPromise? userGesture? throwOnSideEffect? objectGroup? timeout? disableBreaks? replMode? includeCommandLineAPI? allowUnsafeEvalBlockedByCSP? serializationOptions?"),
            "Runtime.callFunctionOn"=> {
                let selectors=["executionContextId","uniqueContextId","objectId"].into_iter().filter(|k|p.get(k).is_some()).count();
                selectors==1 && p["functionDeclaration"].is_string() && self.arguments(p) && (p.get("executionContextId").is_some_and(|v|v==&realm["id"]) || text(p,"uniqueContextId").is_some_and(|v|Some(v)==text(realm,"uniqueId")) || text(p,"objectId").is_some_and(|id|self.handle(id).is_some())) && keys(p,"functionDeclaration executionContextId? uniqueContextId? objectId? arguments? silent? returnByValue? generatePreview? userGesture? awaitPromise? objectGroup? throwOnSideEffect? serializationOptions?")
            }
            _=>false,
        };
        selected.then_some(Command::Allow {
            reply_filter: Some("rootRemote"),
        })
    }
    fn owning_node(&self, p: &Value) -> bool {
        if ["nodeId", "backendNodeId", "objectId"]
            .into_iter()
            .filter(|k| p.get(k).is_some())
            .count()
            != 1
        {
            return false;
        }
        if let Some(id) = p.get("nodeId") {
            return self.ordinary_node(id);
        }
        if let Some(id) = p
            .get("backendNodeId")
            .and_then(Value::as_u64)
            .filter(|x| *x > 0)
        {
            return self.facts["backendNodes"]
                .get(id.to_string())
                .is_some_and(|v| v["backendNodeId"] == id && self.owner(v).is_some());
        }
        self.realm()
            && text(p, "objectId")
                .and_then(|id| self.handle(id))
                .is_some_and(|v| v["subtype"] == "node" && self.owner(v).is_some())
    }
    fn ordinary_dom(&self, m: &str, p: &Value) -> Option<Command> {
        let spec = match m {
            "DOM.getContentQuads" | "DOM.getBoxModel" | "DOM.focus" => {
                "nodeId? backendNodeId? objectId?"
            }
            "DOM.scrollIntoViewIfNeeded" => "nodeId? backendNodeId? objectId? rect?",
            "DOM.getOuterHTML" => "nodeId? backendNodeId? objectId? includeShadowDOM?",
            "DOM.setFileInputFiles" => "nodeId? backendNodeId? objectId? files",
            "DOM.resolveNode" => "nodeId? backendNodeId? executionContextId? objectGroup?",
            "DOM.describeNode" => "nodeId? backendNodeId? objectId? depth? pierce?",
            _ => return None,
        };
        let file_aliases = m == "DOM.setFileInputFiles"
            && keys(p, "objectId backendNodeId files")
            && p["files"]
                .as_array()
                .is_some_and(|files| files.iter().all(Value::is_string))
            && self.realm()
            && text(p, "objectId")
                .and_then(|id| self.handle(id))
                .is_some_and(|h| {
                    h["subtype"] == "node"
                        && h["backendNodeId"] == p["backendNodeId"]
                        && h["published"] == true
                        && self.placed_backend_node(h)
                        && self.facts["fileInputReceiver"]["backendNodeId"] == h["backendNodeId"]
                        && [
                            "objectId",
                            "uniqueId",
                            "sessionId",
                            "revision",
                            "frameId",
                            "loaderId",
                        ]
                        .iter()
                        .all(|k| same(&self.facts["fileInputReceiver"], h, k))
                });
        let safe = (self.owning_node(p) || file_aliases)
            && keys(p, spec)
            && p.get("depth").is_none_or(|v| v == 0)
            && p.get("pierce").is_none_or(|v| v == false)
            && p.get("includeShadowDOM").is_none_or(|v| v == false);
        Some(if safe {
            Command::Allow {
                reply_filter: if file_aliases {
                    Some("ordinaryNodeAck")
                } else if m == "DOM.describeNode" {
                    Some("ordinaryNodeDescription")
                } else {
                    None
                },
            }
        } else {
            Command::Refuse {
                reason: "surface.protected",
            }
        })
    }
    pub(super) fn ordinary_node(&self, id: &Value) -> bool {
        id.as_i64()
            .filter(|v| *v > 0)
            .and_then(|n| self.facts["nodes"].get(n.to_string()))
            .is_some_and(|v| v["nodeId"] == *id && self.owner(v).is_some())
    }

    pub(super) fn failed_child_command(&self, method: &str, p: &Value) -> Option<Command> {
        if !self.page.failed_child_present() {
            return None;
        }
        let deny = || {
            Some(Command::Refuse {
                reason: "surface.protected",
            })
        };
        let allow = |reply_filter| Some(Command::Allow { reply_filter });
        let target = text(p, "targetId");
        let metadata = self.facts["level"] == "browser"
            || !self.page.mixed()
            || target.is_some_and(|id| self.page.failed_target(id));
        if method == "Target.getTargets" {
            return if (self.facts["level"] == "browser"
                || self
                    .page
                    .ordinary_child_owner(self.facts, self.revision)
                    .is_some())
                && self.current()
                && keys(p, "filter?")
                && p.get("filter").is_none_or(Value::is_array)
            {
                allow(Some("targetInfos"))
            } else {
                Some(Command::Refuse {
                    reason: "session.unsupported",
                })
            };
        }
        if method == "Target.getTargetInfo" && metadata && keys(p, "targetId?") && self.current() {
            if target.is_some_and(|id| self.page.covered_target(id) && !self.page.failed_target(id))
            {
                return deny();
            }
            return allow(Some("targetInfo"));
        }
        if method == "Target.attachToTarget" && !self.page.mixed() && !self.page.root_sealed() {
            let known = target.is_some_and(|id| {
                self.page
                    .mapped_target(id)
                    .is_some_and(|f| self.page.ordinary_path(f))
            });
            let info = &self.facts["targetInfo"];
            let external = self.current()
                && target.is_some()
                && target == text(info, "targetId")
                && info["type"] == "page"
                && target.is_some_and(|id| {
                    self.page.mapped_target(id).is_none() && !self.page.frames.contains_key(id)
                })
                && text(info, "url")
                    .is_some_and(|u| !self.engine.url(u) && !self.engine.inheriting(u));
            return if self.current()
                && (known || external)
                && keys(p, "targetId flatten")
                && p["flatten"] == true
            {
                allow(Some("guardedAttachment"))
            } else {
                deny()
            };
        }
        if method == "Target.sendMessageToTarget" || self.page.names_failed(p, 0) {
            return deny();
        }
        if self.page.unplaced_child && (structured_read(method) || pixels(method)) {
            return deny();
        }
        if method == "HeadlessExperimental.beginFrame" {
            return if p.get("screenshot").is_none() {
                allow(Some("headlessAck"))
            } else if self.current()
                && self.root()
                && self.facts["captureBlanking"] == true
                && self.page.mask(method, p, None).is_ok()
            {
                allow(Some("capture"))
            } else {
                Some(Command::Refuse {
                    reason: "resource.protected",
                })
            };
        }
        if self.page.mixed() || self.page.root_sealed() {
            return None;
        }
        if self.current()
            && (self.facts["level"] == "browser"
                || self
                    .page
                    .ordinary_child_owner(self.facts, self.revision)
                    .is_some())
        {
            return None;
        }
        if structured_read(method) || pixels(method) {
            return Some(self.admit(method, p));
        }
        if !self.current() || self.facts["level"] != "page" || !self.root() {
            return Some(Command::Refuse {
                reason: "session.changed",
            });
        }
        let realm_selector = [
            "uniqueContextId",
            "contextId",
            "executionContextId",
            "objectId",
            "arguments",
        ]
        .iter()
        .any(|k| p.get(k).is_some());
        if realm_selector
            && (!self.realm()
                || p.get("uniqueContextId")
                    .is_some_and(|v| v != &self.facts["realm"]["uniqueId"])
                || ["contextId", "executionContextId"]
                    .iter()
                    .any(|k| p.get(k).is_some_and(|v| v != &self.facts["realm"]["id"]))
                || p.get("objectId")
                    .is_some_and(|v| v.as_str().and_then(|id| self.handle(id)).is_none())
                || !self.arguments(p))
        {
            return if method == "Runtime.evaluate" {
                Some(Command::Refuse {
                    reason: "world.unavailable",
                })
            } else {
                deny()
            };
        }
        if method == "Page.addScriptToEvaluateOnNewDocument" {
            return if super::sealed::preload(
                method,
                p,
                self.engine
                    .rules()
                    .sealed_preload_sources
                    .as_deref()
                    .unwrap_or_default(),
            ) {
                allow(None)
            } else {
                deny()
            };
        }
        if let Some(d) = self.ordinary_dom(method, p) {
            return Some(d);
        }
        if matches!(method, "Page.getResourceContent" | "Page.searchInResource") {
            return if self.owns_resource(p) {
                allow(Some("ownedResource"))
            } else {
                deny()
            };
        }
        if method == "Page.createIsolatedWorld" {
            return if p["frameId"] == self.facts["frame"]["frameId"]
                && keys(p, "frameId worldName? grantUniveralAccess?")
                && p.get("grantUniveralAccess").is_none_or(|v| v == false)
            {
                allow(Some("world"))
            } else {
                deny()
            };
        }
        if method == "DOM.querySelector" || method == "DOM.querySelectorAll" {
            return if self.ordinary_node(&p["nodeId"])
                && keys(p, "nodeId selector")
                && p["selector"].is_string()
            {
                allow(Some("ordinaryNodes"))
            } else {
                deny()
            };
        }
        if method == "Runtime.getProperties" {
            return if text(p, "objectId").is_some() {
                allow(Some("rootProperties"))
            } else {
                deny()
            };
        }
        if method == "Input.insertText" {
            return if self.owner(&self.facts["focus"]).is_some() {
                allow(None)
            } else {
                deny()
            };
        }
        if method.starts_with("Input.dispatch")
            || method.starts_with("Runtime.")
            || method.starts_with("DOM.")
            || method.starts_with("DOMSnapshot.")
            || method.starts_with("Accessibility.")
            || method.starts_with("Debugger.")
            || method.starts_with("CSS.")
            || method.starts_with("HeapProfiler.")
            || method.starts_with("LayerTree.")
            || method.starts_with("Profiler.")
            || p.get("requestId").is_some()
            || p.get("nodeId").is_some()
            || p.get("backendNodeId").is_some()
        {
            return Some(self.admit(method, p));
        }
        allow(None)
    }

    fn ordinary_dom_event(&self, method: &str, p: &Value) -> bool {
        let node = |n: &Value| {
            self.ordinary_node(&n["nodeId"])
                && [
                    "children",
                    "shadowRoots",
                    "contentDocument",
                    "templateContent",
                    "pseudoElements",
                    "distributedNodes",
                    "importedDocument",
                ]
                .iter()
                .all(|k| n.get(k).is_none())
        };
        match method {
            "DOM.attributeModified"
            | "DOM.attributeRemoved"
            | "DOM.characterDataModified"
            | "DOM.childNodeCountUpdated" => self.ordinary_node(&p["nodeId"]),
            "DOM.setChildNodes" => {
                self.ordinary_node(&p["parentId"])
                    && p["nodes"].as_array().is_some_and(|v| v.iter().all(node))
            }
            "DOM.childNodeInserted" => {
                self.ordinary_node(&p["parentNodeId"])
                    && (p["previousNodeId"] == 0 || self.ordinary_node(&p["previousNodeId"]))
                    && node(&p["node"])
            }
            _ => false,
        }
    }
    pub(super) fn ordinary_root_event(&self, method: &str, p: &Value) -> bool {
        if !self.current() || !self.root() || self.facts["level"] != "page" {
            return false;
        }
        if !p
            .get("frameId")
            .is_none_or(|id| id == &self.facts["frame"]["frameId"])
        {
            return false;
        }
        p.get("frame")
            .is_none_or(|f| f.get("id") == self.facts["frame"].get("frameId"))
            && !pixels(method)
            && (self.ordinary_dom_event(method, p)
                || method.starts_with("Page.")
                || method.starts_with("Browser.")
                || method.starts_with("Emulation.")
                || matches!(
                    method,
                    "Target.targetInfoChanged" | "Target.targetCreated" | "Target.targetDestroyed"
                ))
    }
}
