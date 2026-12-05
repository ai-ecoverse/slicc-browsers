use super::dispatch::{same, text, Proof};
use super::page::MeasuredFrame;
use serde::Deserialize;
use serde_json::Value;

impl Proof<'_, '_> {
    pub(super) fn ordinary_worker(&self, target: &Value) -> bool {
        let c = self.facts;
        let w = &c["worker"];
        let owner = &w["owner"];
        if !self.current()
            || c["documentLocked"] == true
            || c["observed"]["documentLocked"] == true
            || text(w, "targetId").is_none()
            || w["targetId"] != *target
            || !["sessionId", "revision"].iter().all(|k| same(c, w, k))
            || !matches!(
                text(w, "type"),
                Some("worker" | "service_worker" | "shared_worker")
            )
            || w["verifiedOrdinary"] != true
            || !text(w, "url").is_some_and(|url| {
                let class = self.engine.url_class(url);
                !class.protected && class.origin.is_some()
            })
        {
            return false;
        }
        if w["type"] != "worker" {
            return true;
        }
        owner["verifiedOrdinary"] == true
            && text(owner, "id").is_some()
            && text(owner, "loaderId").is_some()
            && MeasuredFrame::deserialize(owner).is_ok_and(|m| {
                let class = self.engine.document_class(&m.frame, m.origin_read);
                !class.protected
                    && !class.sealed
                    && class.origin.is_some()
                    && m.origin_read != super::OriginRead::Failed
                    && (self.page.frames.is_empty()
                        || self.ordinary_event_frame(&owner["id"], false)
                            && self.page.frames.get(m.frame.id.as_str()).is_some_and(|f| {
                                f.facts.loader_id.as_deref() == text(owner, "loaderId")
                            }))
            })
    }

    pub(super) fn worker_realm(&self, r: &Value) -> bool {
        let c = self.facts;
        self.page.frames.is_empty()
            && c["level"] == "child"
            && self.ordinary_worker(&c["targetId"])
            && r.get("frameId").is_none()
            && r["isDefault"] == true
            && text(r, "uniqueId").is_some()
            && r["id"].as_u64().is_some_and(|id| id > 0)
            && ["sessionId", "targetId", "revision"]
                .iter()
                .all(|k| same(c, r, k))
            && r["origin"].as_str().is_some_and(|o| {
                o.is_empty()
                    || !self.engine.url(o)
                        && self.engine.url_class(o).origin
                            == self
                                .engine
                                .url_class(c["worker"]["url"].as_str().unwrap_or_default())
                                .origin
            })
    }

    pub(super) fn unattributed_log(&self, p: &Value) -> bool {
        let c = self.facts;
        if self.page.mixed()
            || self.page.root_sealed()
            || c["documentLocked"] == true
            || c["observed"]["documentLocked"] == true
        {
            return false;
        }
        let worker = p["entry"].get("workerId");
        if self.page.frames.is_empty() {
            return c["level"] == "child"
                && worker.is_none_or(|id| id == &c["targetId"])
                && self.ordinary_worker(&c["targetId"]);
        }
        (!self.routed() || c["framesComplete"] == true)
            && c["framesComplete"] != false
            && worker.is_none_or(|id| self.ordinary_worker(id))
            && c.get("ownFrames").is_none_or(|a| {
                a.as_array().is_some_and(|ids| {
                    ids.iter().all(|id| {
                        id.as_str()
                            .is_some_and(|s| self.page.frames.contains_key(s))
                    })
                })
            })
            && self.page.frames.iter().all(|(&id, f)| {
                self.ordinary_event_frame(&Value::from(id), false)
                    || !self.owns(id)
                        && self.under_frame(f, self.page.root)
                        && !f.class.protected
                        && !f.failed_read
                        && f.class.origin.is_some()
                        && f.facts.loader_id.as_deref().is_some_and(|l| !l.is_empty())
                        && c["boundFrames"]
                            .as_array()
                            .is_some_and(|ids| ids.iter().any(|s| s == id))
            })
    }
}
