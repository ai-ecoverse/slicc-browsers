use super::dispatch::{keys, same, text, Proof};
use super::page::MeasuredFrame;
use serde::Deserialize;
use serde_json::Value;

impl Proof<'_, '_> {
    fn published_initial_detach(&self, p: &Value, parent: &str) -> bool {
        let at = &self.facts["eventArrival"];
        let frame = &at["frame"];
        at["method"] == "Page.frameDetached"
            && frame["attachPublished"] == true
            && frame["verifiedOrdinary"] == true
            && frame["initialDocument"] == true
            && text(frame, "loaderId").is_none()
            && text(frame, "id").is_some_and(|id| Some(id) == text(p, "frameId"))
            && text(frame, "parentId") == Some(parent)
            && matches!(frame["url"].as_str(), Some("" | "about:blank"))
    }

    pub(super) fn retired_detach(&self, method: &str, p: &Value) -> bool {
        let at = &self.facts["eventArrival"];
        let frame = &at["frame"];
        if method != "Page.frameDetached"
            || at["method"] != method
            || !keys(p, "frameId reason")
            || !matches!(text(p, "reason"), Some("remove" | "swap"))
            || text(frame, "id").is_none()
            || text(frame, "id") != text(p, "frameId")
            || self
                .page
                .frames
                .contains_key(text(p, "frameId").unwrap_or_default())
            || !self.ordinary_event_frame(&frame["parentId"], false)
            || frame["verifiedOrdinary"] != true
        {
            return false;
        }
        MeasuredFrame::deserialize(frame).is_ok_and(|m| {
            let class = self.engine.document_class(&m.frame, m.origin_read);
            !class.protected
                && !class.sealed
                && m.origin_read != super::OriginRead::Failed
                && (text(frame, "loaderId").is_some()
                    || text(frame, "parentId")
                        .is_some_and(|parent| self.published_initial_detach(p, parent)))
        })
    }

    pub(super) fn frame_transition(&self, method: &str, p: &Value) -> bool {
        if self.retired_detach(method, p) {
            return true;
        }
        let attach = method == "Page.frameAttached"
            && keys(p, "frameId parentFrameId stack?")
            && p.get("stack")
                .is_none_or(|s| s.is_object() && self.engine.event_urls(s));
        let id = if method == "Page.frameNavigated" {
            text(&p["frame"], "id")
        } else {
            text(p, "frameId")
        };
        let Some(id) = id else { return false };
        let Some(child) = self.page.frames.get(id) else {
            let at = &self.facts["eventArrival"];
            return attach
                && at["method"] == method
                && at["frame"]["initialDocument"] == true
                && text(&at["frame"], "id") == Some(id)
                && text(&at["frame"], "parentId")
                    .is_some_and(|parent| Some(parent) == text(p, "parentFrameId"))
                && self.ordinary_event_frame(&p["parentFrameId"], false);
        };
        let Some(parent) = child.facts.parent_id.as_deref() else {
            return false;
        };
        if !self.ordinary_event_frame(&Value::from(parent), false)
            || child.class.protected
            || child.class.sealed
            || child.failed_read
        {
            return false;
        }
        let fresh = (child.initial_document || child.facts.url == "about:blank")
            && matches!(child.facts.url.as_str(), "" | "about:blank");
        match method {
            "Page.frameAttached" => {
                attach
                    && text(p, "parentFrameId") == Some(parent)
                    && (fresh || child.class.origin.is_some())
            }
            "Page.frameDetached" => {
                keys(p, "frameId reason")
                    && matches!(text(p, "reason"), Some("remove" | "swap"))
                    && (child.class.origin.is_some()
                        || child.initial_document
                            && fresh
                            && self.published_initial_detach(p, parent))
            }
            "Page.frameStartedLoading" => self.owns(id) && fresh && keys(p, "frameId"),
            "Page.frameStoppedLoading" => {
                self.owns(id) && child.initial_document && fresh && keys(p, "frameId")
            }
            "Page.lifecycleEvent" => {
                self.owns(id)
                    && child.initial_document
                    && fresh
                    && keys(p, "frameId loaderId name timestamp")
                    && p["name"].is_string()
                    && p["timestamp"].is_number()
                    && p["loaderId"]
                        .as_str()
                        .is_some_and(|l| l == child.facts.loader_id.as_deref().unwrap_or_default())
            }
            "Page.frameNavigated" if self.owns(id) && fresh => {
                let f = &p["frame"];
                text(f, "parentId") == Some(parent)
                    && text(f, "loaderId").is_some()
                    && text(f, "url").is_some()
                    && MeasuredFrame::deserialize(f).is_ok_and(|m| {
                        let class = self.engine.document_class(&m.frame, m.origin_read);
                        !class.protected && (class.origin.is_some() || m.frame.url == "about:blank")
                    })
            }
            "Network.requestWillBeSent" if self.owns(id) && fresh => {
                let r = &self.facts["request"];
                p["type"] == "Document"
                    && ["sessionId", "revision"]
                        .iter()
                        .all(|k| same(r, self.facts, k))
                    && ["frameId", "loaderId", "requestId"]
                        .iter()
                        .all(|k| same(r, p, k))
                    && r["kind"] == "network"
                    && text(r, "generation")
                        .is_some_and(|g| Some(g) == text(self.facts, "requestGeneration"))
                    && same(r, &p["request"], "url")
                    && self.engine.event_urls(p)
                    && text(r, "url").is_some_and(|u| self.engine.url_class(u).origin.is_some())
            }
            _ => false,
        }
    }
}
