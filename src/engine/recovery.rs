use super::dispatch::{bool_at, keys, same, text, Proof};
use serde_json::Value;

fn http_url(url: &str) -> bool {
    url::Url::parse(url).is_ok_and(|u| {
        matches!(u.scheme(), "http" | "https")
            && u.has_host()
            && u.username().is_empty()
            && u.password().is_none()
    })
}

impl Proof<'_, '_> {
    fn recovery_root(&self, ordinary_pause: Option<&str>) -> bool {
        let a = self.facts;
        let Some(root) = self.owner(&a["frame"]) else {
            return false;
        };
        let Some(failed) = root
            .facts
            .unreachable_url
            .as_deref()
            .filter(|v| !v.is_empty())
        else {
            return false;
        };
        self.current()
            && a["level"] == "page"
            && a["signInHold"].as_bool() == Some(false)
            && root.class.sealed
            && Some(root.facts.id.as_str()) == self.page.root
            && root.facts.url == self.engine.rules().error_page.url
            && self.engine.url(failed)
            && a["targetInfo"]["type"] == "page"
            && bool_at(&a["targetInfo"], "attached")
            && same(a, &a["targetInfo"], "targetId")
            && text(&a["targetInfo"], "url").is_some_and(|url| {
                let base = url.split('#').next().unwrap_or_default();
                (!base.is_empty() && Some(base) == failed.split('#').next())
                    || ordinary_pause == Some(url)
            })
    }

    pub(super) fn recovery_fulfill_shape(p: &Value) -> bool {
        keys(p, "requestId responseCode body?")
            && p["responseCode"]
                .as_u64()
                .is_some_and(|code| (200..300).contains(&code))
            && p.get("body").is_none_or(Value::is_string)
    }

    fn recovery_request(&self, params: &Value) -> bool {
        let r = &self.facts["request"];
        self.request(params, "fetch")
            && same(r, &self.facts["frame"], "frameId")
            && same(r, &self.facts["frame"], "loaderId")
            && r["resourceType"] == "Document"
            && r["stage"] == "request"
            && text(r, "url").is_some_and(|url| http_url(url) && self.recovery_root(Some(url)))
    }

    pub(super) fn recovery_command(&self, method: &str, p: &Value) -> bool {
        match method {
            "Fetch.enable" => {
                self.recovery_root(None)
                    && keys(p, "patterns? handleAuthRequests?")
                    && p.get("handleAuthRequests").is_none_or(Value::is_boolean)
                    && p.get("patterns").is_none_or(|patterns| {
                        patterns.as_array().is_some_and(|ps| {
                            !ps.is_empty()
                                && ps.iter().all(|v| {
                                    keys(v, "resourceType? urlPattern? requestStage?")
                                        && v.get("resourceType").is_none_or(|s| s == "Document")
                                        && v.get("requestStage").is_none_or(|s| s == "Request")
                                        && v.get("urlPattern").is_none_or(Value::is_string)
                                })
                        })
                    })
            }
            "Fetch.disable" => self.recovery_root(None) && keys(p, ""),
            "Fetch.continueRequest" => {
                self.recovery_request(p)
                    && bool_at(&self.facts["request"], "published")
                    && keys(p, "requestId")
            }
            "Fetch.fulfillRequest" => {
                self.recovery_request(p)
                    && bool_at(&self.facts["request"], "published")
                    && Self::recovery_fulfill_shape(p)
            }
            _ => false,
        }
    }

    pub(super) fn recovery_pause(&self, method: &str, p: &Value) -> bool {
        let r = &self.facts["request"];
        method == "Fetch.requestPaused"
            && self.recovery_request(p)
            && p["resourceType"] == "Document"
            && same(r, p, "frameId")
            && same(r, &p["request"], "url")
            && p.get("responseStatusCode").is_none()
            && p.get("responseErrorReason").is_none()
    }
}
