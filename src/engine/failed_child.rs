use super::dispatch::{keys, same, text, Command, Proof};
use super::page::{MeasuredPage, Partition, Placed};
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
    )
}

pub(super) fn interval_sensitive(method: &str) -> bool {
    structured_read(method)
        || pixels(method)
        || matches!(
            method,
            "Target.getTargets"
                | "Target.getTargetInfo"
                | "Target.attachToTarget"
                | "DOM.querySelector"
                | "DOM.querySelectorAll"
                | "Runtime.getProperties"
        )
}

impl Partition<'_> {
    pub(super) fn target_frame(&self, id: &str) -> Option<&Placed<'_>> {
        self.frames
            .values()
            .find(|p| p.target_id == Some(id))
            .or_else(|| self.frames.get(id).filter(|p| p.target_id.is_none()))
    }
    pub(super) fn covered_target(&self, id: &str) -> bool {
        self.target_frame(id)
            .is_some_and(|f| self.below_failed_child(f))
    }
    fn names_failed(&self, value: &Value, depth: u8) -> bool {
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
    pub(super) fn failed_target(&self, id: &str) -> bool {
        self.target_frame(id).is_some_and(|f| f.failed_child)
    }

    pub(super) fn child_page(&self, page: &MeasuredPage, facts: &Value) -> Option<MeasuredPage> {
        if !self.hidden_session(facts) || self.protected_root() || self.missing_placement() {
            return None;
        }
        let owner = &facts["frame"];
        let id = text(owner, "frameId")?;
        let p = self.frames.get(id)?;
        if !p.failed_child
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
        let mut root = page.frames.iter().find(|f| f.frame.id == id)?.clone();
        root.frame.parent_id = None;
        root.frame.kind = None;
        Some(MeasuredPage {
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
            return if self.facts["level"] == "browser" && self.current() && keys(p, "") {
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
        if method == "Target.attachToTarget" && target.is_some_and(|id| self.page.failed_target(id))
        {
            return if self.current() && keys(p, "targetId flatten") && p["flatten"] == true {
                allow(Some("sealedAttachment"))
            } else {
                deny()
            };
        }
        if method == "Target.attachToTarget" && !self.page.mixed() && !self.page.root_sealed() {
            let known = target.is_some_and(|id| {
                self.page
                    .target_frame(id)
                    .is_some_and(|f| !f.class.protected && !self.page.below_failed_child(f))
            });
            if !known {
                return deny();
            }
        }
        if method == "Target.sendMessageToTarget" || self.page.names_failed(p, 0) {
            return deny();
        }
        if self.page.mixed() || self.page.root_sealed() {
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
            && (method.starts_with("Page.")
                || method.starts_with("Browser.")
                || method.starts_with("Emulation.")
                || matches!(
                    method,
                    "Target.targetInfoChanged" | "Target.targetCreated" | "Target.targetDestroyed"
                ))
    }
}
