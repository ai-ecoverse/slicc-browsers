use super::dispatch::{keys, same, text, Proof};
use super::page::MeasuredFrame;
use serde::Deserialize;
use serde_json::Value;

impl Proof<'_, '_> {
    pub(super) fn retired_detach(&self, method: &str, p: &Value) -> bool {
        let at = &self.facts["eventArrival"];
        let frame = &at["frame"];
        if method != "Page.frameDetached"
            || at["method"] != method
            || !keys(p, "frameId reason")
            || !matches!(text(p, "reason"), Some("remove" | "swap"))
            || text(frame, "id").is_none()
            || text(frame, "id") != text(p, "frameId")
            || text(frame, "loaderId").is_none()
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
            !class.protected && !class.sealed && m.origin_read != super::OriginRead::Failed
        })
    }

    pub(super) fn frame_transition(&self, method: &str, p: &Value) -> bool {
        if self.retired_detach(method, p) {
            return true;
        }
        let id = if method == "Page.frameNavigated" {
            text(&p["frame"], "id")
        } else {
            text(p, "frameId")
        };
        let Some(id) = id else { return false };
        let Some(child) = self.page.frames.get(id) else {
            let at = &self.facts["eventArrival"];
            return method == "Page.frameAttached"
                && keys(p, "frameId parentFrameId")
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
                keys(p, "frameId parentFrameId")
                    && text(p, "parentFrameId") == Some(parent)
                    && (fresh || child.class.origin.is_some())
            }
            "Page.frameDetached" => {
                keys(p, "frameId reason")
                    && matches!(text(p, "reason"), Some("remove" | "swap"))
                    && child.class.origin.is_some()
            }
            "Page.frameStartedLoading" => self.owns(id) && fresh && keys(p, "frameId"),
            "Page.frameNavigated" if self.owns(id) && fresh => {
                let f = &p["frame"];
                text(f, "parentId") == Some(parent)
                    && text(f, "loaderId").is_some()
                    && text(f, "url").is_some()
                    && MeasuredFrame::deserialize(f).is_ok_and(|m| {
                        let class = self.engine.document_class(&m.frame, m.origin_read);
                        !class.protected
                            && !class.sealed
                            && (class.origin.is_some() || m.frame.url == "about:blank")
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
