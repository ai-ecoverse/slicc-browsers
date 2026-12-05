use super::dispatch::{same, text, Proof};
use super::page::{MeasuredPage, Partition, Placed};
use serde_json::Value;

impl Partition<'_> {
    fn path(&self, p: &Placed<'_>, accept: impl Fn(&Placed<'_>) -> bool) -> bool {
        let Some(mut f) = self.frames.get(p.facts.id.as_str()) else {
            return false;
        };
        loop {
            if f.facts.loader_id.as_deref().is_none_or(str::is_empty) || !accept(f) {
                return false;
            }
            if self.root == Some(f.facts.id.as_str()) {
                return true;
            }
            let Some(parent) = f
                .facts
                .parent_id
                .as_deref()
                .and_then(|id| self.frames.get(id))
            else {
                return false;
            };
            f = parent;
        }
    }
    pub(super) fn complete_path(&self, p: &Placed<'_>) -> bool {
        self.path(p, |_| true)
    }
    pub(super) fn ordinary_path(&self, p: &Placed<'_>) -> bool {
        self.path(p, |f| !f.class.protected && !f.class.sealed)
    }
    pub(super) fn matches_ancestry(&self, p: &Placed<'_>, info: &Value) -> bool {
        let Some(parent) = p
            .facts
            .parent_id
            .as_deref()
            .and_then(|id| self.frames.get(id))
        else {
            return false;
        };
        let mut owner = parent;
        while owner.target_id.is_none() && Some(owner.facts.id.as_str()) != self.root {
            let Some(next) = owner
                .facts
                .parent_id
                .as_deref()
                .and_then(|id| self.frames.get(id))
            else {
                return false;
            };
            owner = next;
        }
        info.get("parentFrameId")
            .is_none_or(|id| id == &parent.facts.id)
            && info
                .get("parentId")
                .is_none_or(|id| id == owner.target_id.unwrap_or(&owner.facts.id))
            && self.ordinary_path(parent)
    }
}

impl Proof<'_, '_> {
    pub(super) fn visible_iframe(&self, info: &Value) -> bool {
        if info["type"] != "iframe" {
            return true;
        }
        let Some(id) = text(info, "targetId") else {
            return false;
        };
        if let Some(placed) = self.page.target_frame(id) {
            return self.page.matches_ancestry(placed, info)
                && (placed.failed_child
                    || (info["url"] == placed.facts.url && self.page.ordinary_path(placed)));
        }
        let entry = &self.facts["foreignPlacements"][id];
        if !self.current()
            || !same(self.facts, entry, "sessionId")
            || !same(self.facts, entry, "revision")
            || !same(info, entry, "targetId")
        {
            return false;
        }
        let Ok(snapshot) = serde_json::from_value::<MeasuredPage>(entry["page"].clone()) else {
            return false;
        };
        if snapshot.revision != *self.revision
            || snapshot.frames.is_empty()
            || snapshot.frames.len() > 256
        {
            return false;
        }
        let Ok(view) = self.engine.partition(&snapshot, false) else {
            return false;
        };
        let Some(root) = view.root.and_then(|id| view.frames.get(id)) else {
            return false;
        };
        let Some(placed) = view.target_frame(id) else {
            return false;
        };
        let top = &entry["top"];
        !view.missing_placement()
            && view.ordinary_path(placed)
            && view.matches_ancestry(placed, info)
            && (info.get("parentFrameId").is_some() || info.get("parentId").is_some())
            && !self.engine.inheriting(&placed.facts.url)
            && info["url"] == placed.facts.url
            && top["type"] == "page"
            && top["url"] == root.facts.url
            && top.get("browserContextId") == info.get("browserContextId")
            && text(top, "targetId") == Some(root.target_id.unwrap_or(&root.facts.id))
            && view.frames.values().all(|f| {
                [f.facts.id.as_str(), f.target_id.unwrap_or(&f.facts.id)]
                    .iter()
                    .all(|id| {
                        !self.page.frames.contains_key(id) && self.page.target_frame(id).is_none()
                    })
            })
    }
    pub(super) fn placed_backend_node(&self, h: &Value) -> bool {
        let Some(id) = h["backendNodeId"].as_u64().filter(|n| *n > 0) else {
            return false;
        };
        let n = &self.facts["backendNodes"][id.to_string()];
        n["backendNodeId"] == id
            && self.owner(n).is_some()
            && ["frameId", "loaderId", "sessionId", "revision"]
                .iter()
                .all(|k| same(n, h, k))
    }
    pub(super) fn attachment(&self, p: &Value, result: &Value) -> bool {
        let c = &self.facts["child"];
        let Some(sid) = text(result, "sessionId") else {
            return false;
        };
        let info = &c["targetInfo"];
        if !self.current()
            || text(self.facts, "sessionId") == Some(sid)
            || text(c, "sessionId") != Some(sid)
            || text(c, "parentSessionId") != text(self.facts, "sessionId")
            || !same(c, self.facts, "revision")
            || !same(c, p, "targetId")
            || !same(c, info, "targetId")
            || c["state"] != "attached"
            || c["visibility"] != "public"
            || text(c, "frameId").is_none()
            || text(c, "loaderId").is_none()
        {
            return false;
        }
        let Some(id) = text(p, "targetId") else {
            return false;
        };
        if let Some(f) = self.page.mapped_target(id) {
            return self.page.ordinary_path(f)
                && text(c, "frameId") == Some(&f.facts.id)
                && text(c, "loaderId") == f.facts.loader_id.as_deref()
                && (if f.facts.parent_id.is_some() {
                    info["type"] == "iframe" && self.visible_iframe(info)
                } else {
                    info["type"] == "page"
                        && info["url"] == f.facts.url
                        && self.page.ordinary_path(f)
                });
        }
        let earlier = &self.facts["dispatchedTarget"];
        info["type"] == "page"
            && same(earlier, self.facts, "sessionId")
            && same(earlier, self.facts, "revision")
            && ["targetId", "frameId", "loaderId"]
                .iter()
                .all(|k| same(earlier, c, k))
            && same(earlier, info, "url")
            && same(info, &self.facts["targetInfo"], "url")
            && same(info, &self.facts["targetInfo"], "targetId")
            && text(info, "url").is_some_and(|u| !self.engine.url(u) && !self.engine.inheriting(u))
    }
    pub(super) fn owns_resource(&self, p: &Value) -> bool {
        let r = &self.facts["resource"];
        !self.page.unplaced_child
            && self.current()
            && self.owner(r).is_some()
            && same(r, p, "frameId")
            && same(r, p, "url")
            && text(r, "url").is_some_and(|u| self.engine.ordinary_http(u))
            && text(r, "requestId").is_some()
            && r["completed"] == true
    }
}
