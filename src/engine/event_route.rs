use super::dispatch::{same, text, Proof};
use super::page::Placed;
use serde_json::Value;

impl Proof<'_, '_> {
    pub(super) fn under_frame(&self, frame: &Placed<'_>, id: Option<&str>) -> bool {
        std::iter::successors(Some(frame), |p| {
            self.page.frames.get(p.facts.parent_id.as_deref()?)
        })
        .any(|p| Some(p.facts.id.as_str()) == id)
    }

    pub(super) fn routed(&self) -> bool {
        let c = self.facts;
        c.get("eventRoute").is_some() || c.get("eventArrival").is_some() || c["eventRoutes"] == true
    }

    pub(super) fn anchor(&self) -> Option<&str> {
        if self.routed() {
            text(&self.facts["eventRoute"], "frameId")
        } else {
            self.page.root
        }
    }

    pub(super) fn owns(&self, id: &str) -> bool {
        Some(id) == self.anchor()
            || self.facts["ownFrames"]
                .as_array()
                .map_or(!self.routed(), |ids| ids.iter().any(|v| v == id))
    }

    pub(super) fn event_route(&self, method: &str) -> bool {
        let c = self.facts;
        let route = &c["eventRoute"];
        let at = &c["eventArrival"];
        self.current()
            && route["published"] == true
            && at["published"] == true
            && same(route, at, "generation")
            && same(route, at, "targetId")
            && match text(route, "kind") {
                Some("attached") => same(at, route, "sessionId"),
                Some("pageRoot") => {
                    at.get("sessionId").is_none()
                        && c["level"] == "page"
                        && self.page.root.is_some()
                        && text(route, "frameId") == self.page.root
                }
                Some("browserRoot") => {
                    at.get("sessionId").is_none()
                        && c["level"] == "browser"
                        && !method.starts_with("Runtime.")
                        && !method.starts_with("Page.")
                }
                _ => false,
            }
            && ["sessionId", "targetId", "revision"]
                .iter()
                .all(|key| same(c, route, key))
            && match self.page.root {
                Some(root) => text(route, "frameId")
                    .and_then(|id| self.page.frames.get(id))
                    .is_some_and(|frame| self.under_frame(frame, Some(root))),
                None => self.page.frames.is_empty() && route.get("frameId").is_none(),
            }
    }

    pub(super) fn on_event_route(&self, frame: &Placed<'_>) -> bool {
        self.under_frame(frame, self.anchor()) && self.owns(&frame.facts.id)
    }

    pub(super) fn ordinary_event_frame(&self, id: &Value, sealed_envelope: bool) -> bool {
        let Some(frame) = id.as_str().and_then(|id| self.page.frames.get(id)) else {
            return false;
        };
        if !self.on_event_route(frame)
            || !self.facts.get("boundFrames").map_or(!self.routed(), |a| {
                a.as_array().is_some_and(|ids| ids.contains(id))
            })
        {
            return false;
        }
        if frame.class.sealed || frame.class.protected || frame.failed_read {
            return sealed_envelope && frame.class.sealed && self.anchor() == id.as_str();
        }
        frame
            .facts
            .loader_id
            .as_deref()
            .is_some_and(|s| !s.is_empty())
            && (frame.class.origin.is_some()
                || (self.facts["realm"]["frameId"] == *id
                    && self.owner(&self.facts["realm"]).is_some()
                    && self.realm_in(frame, true)))
    }

    pub(super) fn event_claims(&self, method: &str, params: &Value, rewritten: bool) -> bool {
        let route = &self.facts["eventRoute"];
        let sealed = rewritten && self.page.root_sealed();
        if sealed && self.anchor() != self.page.root {
            return false;
        }
        let request = &self.facts["request"];
        if self.routed()
            && rewritten
            && !sealed
            && super::sealed::retained_request(method, params, self.facts)
            && !["sessionId", "targetId", "frameId"]
                .iter()
                .all(|key| same(route, request, key))
        {
            return false;
        }
        let metadata = matches!(
            method,
            "Target.targetCreated" | "Target.targetInfoChanged" | "Target.attachedToTarget"
        );
        if sealed && metadata && !self.ordinary_event_frame(&params["targetInfo"]["targetId"], true)
        {
            return false;
        }
        let transition = self.frame_transition(method, params);
        if method == "Page.frameAttached" && params.get("stack").is_some() && !transition {
            return false;
        }
        if !transition
            && matches!(method, "Page.frameNavigated" | "Page.documentOpened")
            && !self.ordinary_event_frame(&params["frame"]["id"], sealed)
        {
            return false;
        }
        let envelope = sealed
            && (super::sealed::frame_notice(method)
                || method.starts_with("Network.")
                || matches!(
                    method,
                    "Page.javascriptDialogOpening"
                        | "Page.javascriptDialogClosed"
                        | "Page.frameStartedNavigating"
                ));
        let mut todo = vec![params];
        while let Some(raw) = todo.pop() {
            match raw {
                Value::Array(items) => todo.extend(items),
                Value::Object(map) => {
                    if map.get("frameId").is_some_and(|id| {
                        let direct = std::ptr::eq(params, raw);
                        !(transition && direct && method != "Page.frameNavigated"
                            || self.ordinary_event_frame(id, envelope && direct))
                    }) {
                        return false;
                    }
                    todo.extend(map.values());
                }
                _ => (),
            }
        }
        true
    }
}
