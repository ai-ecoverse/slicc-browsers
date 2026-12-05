use super::dispatch::{bool_at, keys, same, text, Proof};
use super::Engine;
use serde_json::Value;

fn http_url(url: &str) -> bool {
    url::Url::parse(url).is_ok_and(|u| {
        matches!(u.scheme(), "http" | "https")
            && u.has_host()
            && u.username().is_empty()
            && u.password().is_none()
    })
}

fn token(value: &str) -> bool {
    !value.is_empty()
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&c))
}

fn header_entries(p: &Value) -> bool {
    p.as_array().is_some_and(|a| {
        a.iter().all(|h| {
            keys(h, "name value")
                && text(h, "name").is_some_and(token)
                && h["value"]
                    .as_str()
                    .is_some_and(|s| s.bytes().all(|c| c == b'\t' || (c >= 32 && c != 127)))
        })
    })
}
fn valid_text(v: &str) -> bool {
    !v.contains(['\r', '\n', '\0'])
}
impl Engine {
    pub(super) fn ordinary_http(&self, url: &str) -> bool {
        http_url(url) && !self.url(url)
    }

    pub(super) fn fetch_continue(&self, p: &Value) -> bool {
        keys(
            p,
            "requestId url? method? postData? headers? interceptResponse?",
        ) && text(p, "requestId").is_some()
            && p.get("url")
                .is_none_or(|v| v.as_str().is_some_and(|url| self.ordinary_http(url)))
            && p.get("method")
                .is_none_or(|v| v.as_str().is_some_and(token))
            && p.get("headers").is_none_or(header_entries)
            && p.get("postData").is_none_or(Value::is_string)
            && p.get("interceptResponse").is_none_or(Value::is_boolean)
    }

    fn clean_header(&self, raw: &str, failed: &str) -> bool {
        if !valid_text(raw) {
            return false;
        }
        let mut value = raw.to_owned();
        for _ in 0..4 {
            let text = value.to_ascii_lowercase();
            let failed = failed.to_ascii_lowercase();
            if !failed.is_empty() && text.contains(&failed) {
                return false;
            }
            if let Ok(u) = url::Url::parse(&failed) {
                if u.host_str().is_some_and(|h| text.contains(h)) {
                    return false;
                }
            }
            let tokens = text.split(|c: char| {
                c.is_ascii_whitespace()
                    || matches!(c, '"' | '\'' | '<' | '>' | ',' | ';' | '(' | ')')
            });
            for token in tokens {
                for (end, _) in token.match_indices("://") {
                    let start = token[..end]
                        .char_indices()
                        .rev()
                        .find(|(_, c)| !(c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.')))
                        .map_or(0, |(i, c)| i + c.len_utf8());
                    if !http_url(&token[start..]) || self.url(&token[start..]) {
                        return false;
                    }
                }
            }
            let next = percent_encoding::percent_decode_str(&value).decode_utf8_lossy();
            if next == value {
                return true;
            }
            value = next.into_owned();
        }
        false
    }
}
impl Proof<'_, '_> {
    pub(super) fn published_fetch(&self, p: &Value) -> bool {
        self.current() && self.request(p, "fetch") && bool_at(&self.facts["request"], "published")
    }
    pub(super) fn projected_recovery(&self, p: &Value, auth: bool) -> Value {
        let failed = self
            .page
            .root
            .and_then(|id| self.page.frames.get(id))
            .and_then(|root| root.facts.unreachable_url.as_deref())
            .unwrap_or_default();
        let mut kept = serde_json::Map::new();
        if let Some(headers) = p["request"]["headers"].as_object() {
            for (k, v) in headers {
                if !matches!(
                    k.to_ascii_lowercase().as_str(),
                    "referer"
                        | "referrer"
                        | "cookie"
                        | "cookie2"
                        | "authorization"
                        | "proxy-authorization"
                ) && self.engine.clean_header(k, failed)
                    && v.as_str()
                        .is_some_and(|v| self.engine.clean_header(v, failed))
                {
                    kept.insert(k.clone(), v.clone());
                }
            }
        }
        super::sealed::recovery_notice(p, Value::Object(kept), auth)
    }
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
        keys(
            p,
            "requestId responseCode responsePhrase? responseHeaders? binaryResponseHeaders? body?",
        ) && p["responseCode"]
            .as_u64()
            .is_some_and(|n| (100..=599).contains(&n))
            && p.get("responsePhrase")
                .is_none_or(|v| v.as_str().is_some_and(valid_text))
            && p.get("responseHeaders").is_none_or(header_entries)
            && p.get("binaryResponseHeaders").is_none_or(Value::is_string)
            && p.get("body").is_none_or(Value::is_string)
    }

    pub(super) fn fetch_fail(p: &Value) -> bool {
        keys(p, "requestId errorReason") && text(p, "errorReason").is_some()
    }

    fn recovery_request(&self, params: &Value, stage: &str) -> bool {
        let r = &self.facts["request"];
        self.request(params, "fetch")
            && same(r, &self.facts["frame"], "frameId")
            && same(r, &self.facts["frame"], "loaderId")
            && r["resourceType"] == "Document"
            && r["stage"] == stage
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
            "Fetch.disable" => p.is_null() || keys(p, ""),
            "Fetch.continueRequest" => {
                self.recovery_request(p, "request") && bool_at(&self.facts["request"], "published")
            }
            "Fetch.fulfillRequest" => {
                self.recovery_request(p, "request")
                    && bool_at(&self.facts["request"], "published")
                    && Self::recovery_fulfill_shape(p)
            }
            "Fetch.failRequest" => {
                self.recovery_request(p, "request")
                    && self.published_fetch(p)
                    && Self::fetch_fail(p)
            }
            "Fetch.continueWithAuth" => {
                self.recovery_request(p, "auth")
                    && self.published_fetch(p)
                    && text(&self.facts["request"], "authOrigin")
                        .is_some_and(|u| http_url(u) && !self.engine.url(u))
                    && keys(p, "requestId authChallengeResponse")
                    && keys(&p["authChallengeResponse"], "response username? password?")
                    && matches!(
                        text(&p["authChallengeResponse"], "response"),
                        Some("Default" | "CancelAuth" | "ProvideCredentials")
                    )
            }
            _ => false,
        }
    }

    pub(super) fn recovery_pause(&self, method: &str, p: &Value) -> bool {
        let r = &self.facts["request"];
        let auth = method == "Fetch.authRequired";
        (method == "Fetch.requestPaused"
            || (auth
                && text(&p["authChallenge"], "origin").is_some_and(|u| {
                    http_url(u) && !self.engine.url(u) && text(r, "authOrigin") == Some(u)
                })
                && matches!(text(&p["authChallenge"], "source"), None | Some("Server"))
                && p["authChallenge"]["realm"].is_string()
                && p["authChallenge"]["scheme"].is_string()))
            && self.recovery_request(p, if auth { "auth" } else { "request" })
            && p["resourceType"] == "Document"
            && same(r, p, "frameId")
            && same(r, &p["request"], "url")
            && p.get("responseStatusCode").is_none()
            && p.get("responseErrorReason").is_none()
    }
}
