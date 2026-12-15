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

    pub(super) fn root_context(&self, frame: &Placed<'_>) -> Option<bool> {
        let f = frame.facts;
        if f.parent_id.is_some()
            || frame.class.origin.is_some()
            || Some(f.id.as_str()) != self.page.root
            || self.anchor() != self.page.root
        {
            return None;
        }
        let blank = f.url == "about:blank";
        if !blank
            && !f
                .url
                .split_once(':')
                .is_some_and(|(s, _)| s.eq_ignore_ascii_case("data"))
        {
            return None;
        }
        let c = self.facts;
        let r = &c["realm"];
        let doc = &c["rootDocument"];
        let initial = frame.initial_document && blank;
        let opener = text(doc, "opener");
        let source = text(doc, "source");
        let origin = r["origin"].as_str();
        Some(
            !frame.class.protected
                && !frame.class.sealed
                && !frame.failed_read
                && r["isDefault"] == true
                && matches!(opener, Some("none" | "ordinary"))
                && if blank {
                    initial && source == Some("initial") || source == Some("client")
                } else {
                    opener == Some("none") || matches!(source, Some("client" | "browser"))
                }
                && same(c, r, "sessionId")
                && same(c, r, "revision")
                && same(c, doc, "targetId")
                && ["sessionId", "revision", "uniqueId", "frameId"]
                    .iter()
                    .all(|k| same(r, doc, k))
                && text(r, "frameId") == Some(&f.id)
                && r["id"].as_u64().is_some_and(|id| id > 0)
                && if initial {
                    r["initialDocument"] == true
                        && doc["initialDocument"] == true
                        && r.get("loaderId").is_none()
                        && doc.get("loaderId").is_none()
                } else {
                    text(r, "loaderId").is_some_and(|id| Some(id) == f.loader_id.as_deref())
                        && same(r, doc, "loaderId")
                }
                && origin.is_some_and(|o| {
                    matches!(o, "" | "null" | "://" | "about://")
                        || blank && !self.engine.url(o) && self.engine.url_class(o).origin.is_some()
                }),
        )
    }

    pub(super) fn ordinary_event_frame(&self, id: &Value, sealed_envelope: bool) -> bool {
        let Some(frame) = id.as_str().and_then(|id| self.page.frames.get(id)) else {
            return false;
        };
        if !self.on_event_route(frame) || !self.event_frame_bound(id) {
            return false;
        }
        if frame.class.sealed || frame.class.protected || frame.failed_read {
            return sealed_envelope && frame.class.sealed && self.anchor() == id.as_str();
        }
        if let Some(ordinary) = self.root_context(frame) {
            return ordinary;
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

    fn event_frame_bound(&self, id: &Value) -> bool {
        self.facts.get("boundFrames").map_or(!self.routed(), |a| {
            a.as_array().is_some_and(|ids| ids.contains(id))
        })
    }

    pub(super) fn source_realm(&self, r: &Value) -> bool {
        r["isDefault"] == true
            && matches!(r["origin"].as_str(), Some("null" | "://"))
            && r["id"].as_u64().is_some_and(|n| n > 0)
            && self
                .owner(r)
                .is_some_and(|p| self.opaque_root_world(p, text(r, "uniqueId")))
            && self.source_event_frame(&r["frameId"], false)
            && self.anchor().is_some_and(|id| {
                let id = Value::from(id);
                self.ordinary_event_frame(&id, false) || self.source_event_frame(&id, false)
            })
    }

    fn source_event_frame(&self, id: &Value, sheet: bool) -> bool {
        id.as_str()
            .and_then(|id| self.page.frames.get(id))
            .is_some_and(|frame| {
                self.on_event_route(frame)
                    && self.event_frame_bound(id)
                    && self.opaque_source_owner(frame, sheet)
            })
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
            && self.engine.retained_request(method, params, self.facts)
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
        if method == "Page.frameAttached"
            && text(params, "frameId")
                .and_then(|id| self.page.frames.get(id))
                .is_some_and(|child| {
                    child.facts.parent_id.as_deref() != text(params, "parentFrameId")
                })
        {
            return false;
        }
        let transition = self.frame_transition(method, params);
        if !transition
            && matches!(method, "Page.frameNavigated" | "Page.documentOpened")
            && !self.ordinary_event_frame(&params["frame"]["id"], sealed)
        {
            return false;
        }
        let envelope = sealed
            && (super::sealed::frame_notice(method)
                || matches!(method, "Fetch.requestPaused" | "Fetch.authRequired")
                || method.starts_with("Network.")
                || matches!(
                    method,
                    "Page.javascriptDialogOpening"
                        | "Page.javascriptDialogClosed"
                        | "Page.frameStartedNavigating"
                ));
        let mut todo = vec![params];
        let source = matches!(
            method,
            "Debugger.scriptParsed" | "Debugger.scriptFailedToParse" | "CSS.styleSheetAdded"
        );
        while let Some(raw) = todo.pop() {
            match raw {
                Value::Array(items) => todo.extend(items),
                Value::Object(map) => {
                    if map.get("frameId").is_some_and(|id| {
                        let direct = std::ptr::eq(params, raw);
                        !(transition && direct && method != "Page.frameNavigated"
                            || self.ordinary_event_frame(id, envelope && direct)
                            || source
                                && self.source_event_frame(id, method == "CSS.styleSheetAdded"))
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
