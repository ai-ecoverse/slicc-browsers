use super::dispatch::{bool_at, same, text, Proof};
use super::DocumentEvidence;
use serde_json::Value;

impl Proof<'_, '_> {
    fn ordinary_request_source(&self, receipt: &Value, journal: &[DocumentEvidence]) -> bool {
        let Some((id, loader)) = text(receipt, "frameId").zip(text(receipt, "loaderId")) else {
            return false;
        };
        if journal
            .iter()
            .any(|fact| fact.frame_id == id && fact.loader_id == loader)
        {
            return false;
        }
        let Some(source) = self.page.frames.get(id) else {
            return true;
        };
        match source.facts.loader_id.as_deref() {
            None | Some("") => false,
            Some(current) if current != loader => true,
            _ => {
                !source.class.protected
                    && !source.class.sealed
                    && !source.failed_read
                    && self.under_frame(source, self.page.root)
                    && self.facts["boundFrames"]
                        .as_array()
                        .is_some_and(|a| a.iter().any(|f| f == id))
            }
        }
    }

    fn settlement_document(&self, receipt: &Value) -> bool {
        let Some(root) = self.owner(&self.facts["frame"]) else {
            return false;
        };
        if self.page.root != Some(root.facts.id.as_str())
            || self.page.root != text(receipt, "rootFrameId")
            || root.failed_read
        {
            return false;
        }
        let Some(original) = text(receipt, "rootLoaderId") else {
            return false;
        };
        if text(receipt, "frameId") == self.page.root && text(receipt, "loaderId") != Some(original)
        {
            return false;
        }
        !root.class.sealed
            || (root.facts.url == self.engine.rules().error_page.url
                && root.facts.loader_id.as_deref() != Some(original)
                && root
                    .facts
                    .unreachable_url
                    .as_deref()
                    .is_some_and(|url| self.engine.url(url)))
    }

    pub(super) fn settlement(
        &self,
        method: &str,
        p: &Value,
        sent: bool,
        journal: &[DocumentEvidence],
    ) -> Option<bool> {
        let a = self.facts;
        if a.get("fetchSettlement").is_none() && a.get("deliveredRequest").is_none() {
            return None;
        }
        let r = &a["request"];
        let d = &a["deliveredRequest"];
        let route = &a["eventRoute"];
        Some(
            a["fetchSettlement"] == true
                && self.current()
                && a["level"] == "page"
                && a["signInHold"] == false
                && !self.page.missing_placement()
                && route["kind"] == "attached"
                && bool_at(route, "published")
                && ["targetId", "sessionId", "revision"]
                    .iter()
                    .all(|k| same(a, route, k))
                && text(route, "frameId") == self.page.root
                && ["connectionId", "targetId", "sessionId"]
                    .iter()
                    .all(|k| same(a, d, k))
                && text(route, "generation").is_some_and(|g| Some(g) == text(d, "routeGeneration"))
                && bool_at(d, "published")
                && d["kind"] == "fetch"
                && d["stage"] == "request"
                && text(d, "url").is_some_and(|url| self.engine.ordinary_http(url))
                && self.ordinary_request_source(d, journal)
                && r.get("published").is_none_or(|v| v == true)
                && [d, r].iter().all(|s| {
                    s.get("sealed").is_none_or(|v| v == false)
                        && s.get("privateResponse").is_none_or(|v| v == false)
                        && s.get("visibility").is_none_or(|v| v == "public")
                })
                && [
                    "kind",
                    "stage",
                    "url",
                    "frameId",
                    "loaderId",
                    "revision",
                    "connectionId",
                    "targetId",
                    "sessionId",
                    "routeGeneration",
                    "requestId",
                    "generation",
                ]
                .iter()
                .all(|k| same(d, r, k))
                && text(r, "generation") == text(a, "requestGeneration")
                && same(r, p, "requestId")
                && self.settlement_document(d)
                && (if sent {
                    r["state"] == "sent"
                        && r["command"]["method"] == method
                        && r["command"].get("params") == Some(p)
                } else {
                    r["state"] == "pending" && r.get("command").is_none()
                })
                && match method {
                    "Fetch.continueRequest" => {
                        self.engine.fetch_continue(p)
                            && p["interceptResponse"] != true
                            && (p.get("url").is_none() || same(d, r, "networkId"))
                    }
                    "Fetch.fulfillRequest" => Self::recovery_fulfill_shape(p),
                    "Fetch.failRequest" => Self::fetch_fail(p),
                    _ => false,
                },
        )
    }
}
