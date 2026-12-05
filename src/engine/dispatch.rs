use super::page::{MappedPage, MeasuredPage, Partition, Placed};
use super::Engine;
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub(super) const COMMANDS: &str = include_str!("command.table");
pub(super) const EVENTS: &str = include_str!("event.table");

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct DispatchEnvelope<P> {
    pub method: String,
    pub params: Value,
    pub page: P,
    #[serde(default)]
    pub addressed: Value,
    #[serde(default)]
    pub context: Value,
}

pub type DispatchFacts = DispatchEnvelope<MeasuredPage>;
pub type MappedDispatchFacts = DispatchEnvelope<MappedPage>;
impl From<DispatchFacts> for MappedDispatchFacts {
    fn from(f: DispatchFacts) -> Self {
        Self {
            method: f.method,
            params: f.params,
            page: f.page.into(),
            addressed: f.addressed,
            context: f.context,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum Command {
    Allow {
        #[serde(rename = "replyFilter", skip_serializing_if = "Option::is_none")]
        reply_filter: Option<&'static str>,
    },
    Refuse {
        reason: &'static str,
    },
}

pub(super) fn rule<'a>(table: &'a str, method: &str) -> Option<(&'a str, &'a str)> {
    table.lines().find_map(|line| {
        let (name, entry) = line.split_once(' ')?;
        (name == method).then(|| entry.split_once(' ').unwrap_or((entry, "")))
    })
}

pub(super) fn keys(v: &Value, spec: &str) -> bool {
    v.as_object().is_some_and(|obj| {
        spec.split_whitespace()
            .all(|k| k.ends_with('?') || obj.contains_key(k))
            && obj.keys().all(|k| {
                spec.split_whitespace()
                    .any(|s| s.trim_end_matches('?') == k)
            })
    })
}

pub(super) fn text<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
    v.get(k)?.as_str().filter(|s| !s.is_empty())
}

pub(super) fn same(a: &Value, b: &Value, k: &str) -> bool {
    text(a, k).is_some_and(|s| Some(s) == text(b, k))
}

pub(super) fn bool_at(v: &Value, k: &str) -> bool {
    v[k].as_bool() == Some(true)
}

pub(super) struct Proof<'a, 'b> {
    pub engine: &'a Engine,
    pub page: &'a Partition<'b>,
    pub facts: &'a Value,
    pub revision: &'b Option<String>,
}

impl Proof<'_, '_> {
    pub fn current(&self) -> bool {
        text(self.facts, "revision").is_some_and(|r| Some(r) == self.revision.as_deref())
            && text(self.facts, "sessionId").is_some()
            && self.facts["visibility"] == "public"
            && matches!(
                text(self.facts, "level"),
                Some("page" | "child" | "browser")
            )
    }

    pub fn owner(&self, v: &Value) -> Option<&Placed<'_>> {
        let p = self.page.frames.get(text(v, "frameId")?)?;
        if !self.facts["boundFrames"]
            .as_array()?
            .iter()
            .any(|id| id.as_str() == Some(p.facts.id.as_str()))
        {
            return None;
        }
        (same(self.facts, v, "sessionId")
            && same(self.facts, v, "revision")
            && !p.class.protected
            && !self.page.below_failed_child(p)
            && (!self.page.failed_child_present() || self.page.ordinary_path(p))
            && text(v, "loaderId").is_some_and(|l| Some(l) == p.facts.loader_id.as_deref()))
        .then_some(p)
    }

    pub(super) fn root_evaluation(&self, method: &str, p: &Value) -> bool {
        self.page.failed_child_present()
            && !self.page.root_sealed()
            && method == "Runtime.evaluate"
            && self.current()
            && self.root()
            && self.facts["level"] == "page"
            && p["expression"].is_string()
            && ["contextId", "uniqueContextId", "objectId"]
                .iter()
                .all(|k| p.get(k).is_none())
    }

    pub fn root(&self) -> bool {
        self.owner(&self.facts["frame"])
            .is_some_and(|p| Some(p.facts.id.as_str()) == self.page.root)
    }

    pub fn realm(&self) -> bool {
        let r = &self.facts["realm"];
        self.owner(r).is_some_and(|p| self.realm_in(p, false))
    }

    pub(super) fn realm_in(&self, p: &Placed<'_>, require_document: bool) -> bool {
        let r = &self.facts["realm"];
        let Some(origin) = r["origin"].as_str() else {
            return false;
        };
        if text(r, "uniqueId").is_none()
            || !r["id"].as_u64().is_some_and(|n| n > 0)
            || (origin != "about://" && self.engine.url(origin))
        {
            return false;
        }
        let opaque = matches!(origin, "" | "null" | "://" | "about://");
        let receipt = |name: &str| {
            let v = &self.facts[name];
            ["sessionId", "revision", "frameId", "loaderId", "uniqueId"]
                .iter()
                .all(|k| same(r, v, k))
        };
        let known_origin = p.class.origin.is_some() || !require_document;
        match r["isDefault"].as_bool() {
            Some(true) => {
                let data_realm = matches!(origin, "null" | "://")
                    && p.facts
                        .url
                        .split_once(':')
                        .is_some_and(|(scheme, _)| scheme.eq_ignore_ascii_case("data"));
                if opaque {
                    data_realm || (p.facts.url == "about:blank" && receipt("ownedBlank"))
                } else {
                    known_origin
                        && (p.class.origin.is_none()
                            || self.engine.url_class(origin).origin == p.class.origin)
                }
            }
            Some(false) => known_origin && receipt("confinedWorld"),
            None => false,
        }
    }

    pub(super) fn handle(&self, id: &str) -> Option<&Value> {
        let r = &self.facts["realm"];
        let h = self.facts["objects"].get(id)?;
        (text(h, "objectId") == Some(id)
            && (!self.page.failed_child_present()
                || h["subtype"] != "node"
                || self.placed_backend_node(h))
            && ["sessionId", "revision", "frameId", "loaderId", "uniqueId"]
                .iter()
                .all(|k| same(h, r, k)))
        .then_some(h)
    }

    pub(super) fn arguments(&self, p: &Value) -> bool {
        p.get("arguments").is_none_or(|a| {
            a.as_array().is_some_and(|a| {
                a.iter().all(|v| {
                    keys(v, "value? unserializableValue? objectId?")
                        && v.as_object().is_some_and(|o| o.len() <= 1)
                        && v.get("objectId")
                            .is_none_or(|id| id.as_str().and_then(|s| self.handle(s)).is_some())
                })
            })
        })
    }

    pub fn request(&self, params: &Value, kind: &str) -> bool {
        let h = &self.facts["request"];
        self.owner(h).is_some()
            && same(h, params, "requestId")
            && h["kind"] == kind
            && text(h, "generation")
                .is_some_and(|g| Some(g) == text(self.facts, "requestGeneration"))
            && text(h, "url").is_some_and(|url| !self.engine.url(url))
    }

    fn hit(&self, input: &Value, point: &Value) -> bool {
        self.owner(input).is_some()
            && ["x", "y"].iter().all(|k| {
                point[*k]
                    .as_f64()
                    .is_some_and(|n| input[*k].as_f64() == Some(n))
            })
    }

    fn touch(&self, p: &Value) -> bool {
        let Some(points) = p["touchPoints"].as_array() else {
            return false;
        };
        let Some(hits) = self.facts["hits"].as_array() else {
            return false;
        };
        if points.is_empty() {
            return matches!(text(p, "type"), Some("touchEnd" | "touchCancel"))
                && !hits.is_empty()
                && hits
                    .iter()
                    .all(|h| self.owner(h).is_some() && bool_at(h, "activeTouch"));
        }
        matches!(text(p, "type"), Some("touchStart" | "touchMove"))
            && points.len() == hits.len()
            && points
                .iter()
                .zip(hits)
                .all(|(pt, h)| self.hit(h, pt) && pt.get("id") == h.get("id"))
    }

    pub(super) fn ordinary_origin(&self, value: &Value) -> bool {
        value.as_str().is_some_and(|s| {
            self.engine.url_class(s).origin.as_deref() == Some(s) && !self.engine.url(s)
        })
    }

    fn storage(&self, v: &Value) -> bool {
        let origin = v.get("securityOrigin");
        let storage = v.get("storageKey");
        if let Some(bucket) = v.get("storageBucket") {
            return origin.is_none()
                && storage.is_none()
                && keys(bucket, "storageKey name?")
                && self.storage(bucket);
        }
        if origin.is_none() && storage.is_none() {
            return false;
        }
        origin.is_none_or(|v| self.ordinary_origin(v))
            && storage.is_none_or(|v| {
                v.as_str().is_some_and(|s| {
                    let base = s.split('^').next().unwrap_or_default();
                    let Some(parsed) = self.engine.url_class(base).origin else {
                        return false;
                    };
                    origin.is_none_or(|v| v.as_str() == Some(&parsed))
                        && !self.engine.storage_key(s).protected
                })
            })
    }

    fn allowed(&self, class: &str, method: &str, p: &Value) -> Option<&'static str> {
        let a = self.facts;
        let f = &a["frame"];
        let r = &a["realm"];
        let rw = |k: &str| self.owner(&a[k]).is_some();
        let named = || rw("frame") && same(p, f, "frameId");
        let target = || {
            self.root()
                && text(a, "targetId").is_some()
                && p.get("targetId").is_none_or(|v| v == &a["targetId"])
        };
        let window = || {
            self.root()
                && a["windowId"]
                    .as_i64()
                    .is_some_and(|n| p["windowId"].as_i64() == Some(n))
        };
        let ready = || {
            self.root()
                && keys(p, "expression returnByValue? includeCommandLineAPI?")
                && p.get("returnByValue").is_none_or(Value::is_boolean)
                && matches!(
                    text(p, "expression"),
                    Some(
                        "document.readyState"
                            | "0"
                            | "document.readyState === 'complete' ? location.href : ''"
                    )
                )
        };
        let h = || {
            self.handle(text(p, "objectId")?)
                .and_then(|h| text(h, "subtype"))
        };
        let filter = match class {
            "release"
                if text(
                    p,
                    if method == "Runtime.releaseObject" {
                        "objectId"
                    } else {
                        "objectGroup"
                    },
                )
                .is_some() =>
            {
                "ack"
            }
            "tree" if self.root() => "frameTree",
            "layout" if self.root() => "layout",
            "capture" if self.root() => "capture",
            "world"
                if named()
                    && p.get("worldName").is_none_or(|s| s == "")
                    && p.get("grantUniveralAccess")
                        .is_none_or(|v| v.as_bool() == Some(false)) =>
            {
                "world"
            }
            "cache"
                if self.owner(&a["cache"]).is_some()
                    && same(&a["cache"], p, "cacheId")
                    && self.storage(&a["cache"])
                    && p.get("requestURL")
                        .is_none_or(|s| s.as_str().is_some_and(|u| !self.engine.url(u))) =>
            {
                "scoped"
            }
            "filesystem"
                if keys(
                    &p["bucketFileSystemLocator"],
                    "storageKey bucketName? pathComponents",
                ) && self.storage(&p["bucketFileSystemLocator"]) =>
            {
                "scoped"
            }
            "clearStorage" | "clearOrigin"
                if (if class == "clearOrigin" {
                    self.ordinary_origin(&p["origin"])
                } else {
                    self.storage(p)
                }) && text(p, "storageTypes").is_some_and(|s| {
                    s.split(',').all(|t| {
                        matches!(
                            t,
                            "local_storage"
                                | "indexeddb"
                                | "cache_storage"
                                | "file_systems"
                                | "websql"
                                | "service_workers"
                        )
                    })
                }) =>
            {
                "ack"
            }
            "eval" if ready() => "ready",
            "eval"
                if self.realm()
                    && text(p, "uniqueContextId") == text(r, "uniqueId")
                    && p["expression"].is_string() =>
            {
                "remote"
            }
            "call"
                if self.realm()
                    && self.arguments(p)
                    && p["functionDeclaration"].is_string()
                    && (p.get("objectId").is_none()
                        && text(p, "uniqueContextId") == text(r, "uniqueId")
                        || p.get("uniqueContextId").is_none()
                            && matches!(h(), Some("node" | "array"))) =>
            {
                "remote"
            }
            "props" if self.realm() && h() == Some("array") && bool_at(p, "ownProperties") => {
                "properties"
            }
            "node" if self.realm() && h() == Some("node") => "node",
            "dom" if self.root() => "dom",
            "flat" if self.root() => "flat",
            "snapshot"
                if self.root()
                    && p["computedStyles"]
                        .as_array()
                        .is_some_and(|a| a.iter().all(Value::is_string)) =>
            {
                "snapshot"
            }
            "ax" if named() => "ax",
            "hit" if self.hit(&a["hit"], p) => "ack",
            "touch" if self.touch(p) => "ack",
            "focus" if rw("focus") => "ack",
            "ack" if rw("frame") => "ack",
            "top" if self.root() => "ack",
            "networkRules" if self.root() && super::sealed::network_setting(method, p) => {
                "networkRuleIds"
            }
            "cacheSetting" if self.root() && p["cacheDisabled"].is_boolean() => "ack",
            "conditions" if self.root() && super::sealed::network_setting(method, p) => "ack",
            "fulfill" if self.recovery_command(method, p) => "ack",
            "dialog"
                if rw("dialog")
                    && bool_at(&a["dialog"], "published")
                    && p["accept"].is_boolean() =>
            {
                "ack"
            }
            "navigate"
                if (if p.get("frameId").is_some() {
                    named()
                } else {
                    self.root()
                }) && text(p, "url")
                    .is_some_and(|u| !self.engine.url(u) && url::Url::parse(u).is_ok())
                    && p.get("referrer")
                        .is_none_or(|r| r.as_str().is_some_and(|s| !self.engine.url(s))) =>
            {
                "navigate"
            }
            "reload" if self.root() && p.get("loaderId").is_none_or(|l| l == &f["loaderId"]) => {
                "ack"
            }
            "history"
                if self.root()
                    && p["entryId"]
                        .as_i64()
                        .is_some_and(|n| a["historyEntry"]["id"].as_i64() == Some(n))
                    && self.owner(&a["historyEntry"]).is_some()
                    && text(&a["historyEntry"], "url").is_some_and(|s| !self.engine.url(s)) =>
            {
                "ack"
            }
            "historyList" if self.root() => "history",
            "ownTarget" if target() => "window",
            "window" if window() => "window",
            "resize"
                if window() && keys(&p["bounds"], "width? height? left? top? windowState?") =>
            {
                "ack"
            }
            "storageFrame" if named() => "storageKey",
            "origin" if self.ordinary_origin(&p["origin"]) => "scoped",
            "scope" if self.storage(p) => "scoped",
            "storage"
                if keys(
                    &p["storageId"],
                    "securityOrigin? storageKey? isLocalStorage",
                ) && p["storageId"]["isLocalStorage"].is_boolean()
                    && self.storage(&p["storageId"]) =>
            {
                "scoped"
            }
            "request" if self.request(p, "network") => "body",
            "pauseBody"
                if self.request(p, "fetch")
                    && a["request"]["stage"] == "response"
                    && bool_at(&a["request"], "published")
                    && a["request"]["bodyMode"] == "whole" =>
            {
                "body"
            }
            "pause"
                if self.request(p, "fetch")
                    && bool_at(&a["request"], "published")
                    && match method {
                        "Fetch.continueRequest" => a["request"]["stage"] == "request",
                        "Fetch.continueResponse" => a["request"]["stage"] == "response",
                        _ => matches!(text(&a["request"], "stage"), Some("request" | "response")),
                    } =>
            {
                "ack"
            }
            "auth"
                if self.request(p, "fetch")
                    && a["request"]["stage"] == "auth"
                    && bool_at(&a["request"], "published")
                    && keys(&p["authChallengeResponse"], "response username? password?") =>
            {
                "ack"
            }
            "stream"
                if rw("stream")
                    && same(p, &a["stream"], "handle")
                    && a["stream"]["kind"] == "ordinaryResource" =>
            {
                if method == "IO.close" {
                    "ack"
                } else {
                    "stream"
                }
            }
            "castAck"
                if rw("cast")
                    && a["cast"]["id"]
                        .as_u64()
                        .is_some_and(|id| p["sessionId"].as_u64() == Some(id)) =>
            {
                "ack"
            }
            _ => return None,
        };
        Some(filter)
    }

    pub fn admit(&self, method: &str, params: &Value) -> Command {
        let deny = |reason| Command::Refuse { reason };
        if !self.current() {
            return deny("session.changed");
        }
        if let Some(d) = self.stock_runtime(method, params) {
            return d;
        }
        let Some((class, spec)) = rule(COMMANDS, method) else {
            return deny("session.unsupported");
        };
        if !keys(params, spec) {
            return deny("command.invalid");
        }
        if self.facts["level"] == "browser" && !matches!(class, "window" | "resize" | "ownTarget") {
            return deny("session.pageOnly");
        }
        if class == "eval"
            && params
                .get("includeCommandLineAPI")
                .is_some_and(|v| v.as_bool() != Some(false))
        {
            return deny("capability.debugger");
        }
        if self.root_evaluation(method, params) {
            return Command::Allow {
                reply_filter: Some("rootRemote"),
            };
        }
        if class == "capture" {
            if let Err(reason) = self.page.mask(method, params, None) {
                return deny(reason);
            }
        }
        match self.allowed(class, method, params) {
            Some(filter) => Command::Allow {
                reply_filter: Some(filter),
            },
            None => deny(match class {
                "fulfill" => "request.pause",
                "hit" | "focus" | "touch" => "input.protected",
                "world" | "eval" | "call" | "props" | "node" => "world.unavailable",
                "pause" | "auth" | "pauseBody" => "request.pause",
                "request" => "request.unseen",
                "storage" | "origin" | "scope" | "filesystem" | "cache" | "clearStorage"
                | "clearOrigin" => "storage.unscoped",
                _ => "surface.protected",
            }),
        }
    }
}

impl Engine {
    pub(super) fn sealed_refusal(
        &self,
        page: &Partition<'_>,
        method: &str,
        params: &Value,
        addressed: &Value,
        revision: &Option<String>,
    ) -> bool {
        if method == "Fetch.continueRequest" && !self.fetch_continue(params) {
            return true;
        }
        if method.starts_with("Fetch.")
            && (page.root_sealed()
                || text(params, "frameId")
                    .and_then(|id| page.frames.get(id))
                    .is_some_and(|p| p.class.sealed))
        {
            if matches!(method, "Fetch.enable" | "Fetch.disable")
                && !super::has(
                    self.rules().sealed_allowed.as_deref().unwrap_or_default(),
                    method,
                )
            {
                return true;
            }
            return !Proof {
                engine: self,
                page,
                facts: addressed,
                revision,
            }
            .recovery_command(method, params);
        }
        (page.root_sealed()
            || text(params, "frameId")
                .and_then(|id| page.frames.get(id))
                .is_some_and(|p| p.class.sealed))
            && !super::sealed::preload(
                method,
                params,
                self.rules()
                    .sealed_preload_sources
                    .as_deref()
                    .unwrap_or_default(),
            )
            && (!super::has(
                self.rules().sealed_allowed.as_deref().unwrap_or_default(),
                method,
            ) || (super::sealed::metadata_filter(method) == Some("frameTree")
                && !params.is_null()
                && !keys(params, ""))
                || !super::sealed::network_setting(method, params))
    }

    pub fn command(&self, f: &DispatchFacts) -> Result<Command, String> {
        self.mapped_command(&f.clone().into())
    }
    pub fn mapped_command(&self, f: &MappedDispatchFacts) -> Result<Command, String> {
        let mut page = self.partition(&f.page, bool_at(&f.addressed, "documentLocked"))?;
        page.unplaced_child = bool_at(&f.addressed, "unplacedChild");
        if f.method.is_empty() || !f.params.is_object() {
            return Err("invalid command facts".into());
        }
        if let Some(reason) = self.scope_refusal(f) {
            return Ok(Command::Refuse { reason });
        }
        if page.conflicting_attach(&f.method, &f.params, &f.addressed["attachTarget"]) {
            return Ok(Command::Refuse {
                reason: "surface.protected",
            });
        }
        if let Some((scoped, addressed)) =
            page.ordinary_sibling_page(&f.page, &f.addressed, &f.method)
        {
            if page.names_failed(&f.params, 0) {
                return Ok(Command::Refuse {
                    reason: "surface.protected",
                });
            }
            return self.mapped_command(&MappedDispatchFacts {
                page: scoped,
                addressed,
                ..f.clone()
            });
        }
        if let Some(scoped) = page.child_page(&f.page, &f.addressed) {
            if f.method.starts_with("Target.")
                && text(&f.params, "targetId").is_some_and(|id| {
                    text(&f.addressed, "targetId") != Some(id)
                        && page
                            .target_frame(id)
                            .is_none_or(|p| p.class.protected || page.below_failed_child(p))
                })
            {
                return Ok(Command::Refuse {
                    reason: "surface.protected",
                });
            }
            return self.mapped_command(&MappedDispatchFacts {
                page: scoped,
                ..f.clone()
            });
        }
        if f.method.starts_with("Fetch.")
            && f.params.get("requestId").is_some()
            && !page.root_sealed()
            && !page.mixed()
            && !(Proof {
                engine: self,
                page: &page,
                facts: &f.addressed,
                revision: &f.page.revision,
            })
            .published_fetch(&f.params)
        {
            return Ok(Command::Refuse {
                reason: "request.pause",
            });
        }
        if page.protected_root()
            || page.hidden_session(&f.addressed)
            || bool_at(&f.addressed, "guardPrivate")
            || (bool_at(&f.addressed, "privatePause")
                && (f.params.get("callFrameId").is_some() || f.method.starts_with("Debugger.")))
            || super::client_tools::private_reference(&f.params, &f.addressed)
            || self.sealed_refusal(&page, &f.method, &f.params, &f.addressed, &f.page.revision)
            || self.retained_request(&f.method, &f.params, &f.addressed)
            || f.addressed.get("visibility").is_some_and(|v| v != "public")
        {
            return Ok(Command::Refuse {
                reason: "surface.protected",
            });
        }
        if let Some(reason) = self.extension_refusal(&page, &f.method) {
            return Ok(Command::Refuse { reason });
        }
        if page.missing_placement()
            && matches!(
                f.method.as_str(),
                "DOM.getDocument" | "DOM.getFlattenedDocument" | "DOMSnapshot.captureSnapshot"
            )
        {
            return Ok(Command::Refuse {
                reason: "reply.unprojectable",
            });
        }
        if self.protected_storage_carrier(&f.method, &f.params) {
            return Ok(Command::Refuse {
                reason: "storage.unscoped",
            });
        }
        if !page.mixed() && !self.known_domain(&f.method) {
            return Ok(Command::Refuse {
                reason: "session.unsupported",
            });
        }
        if page.root_sealed() && f.method == "Fetch.disable" {
            return Ok(Command::Allow {
                reply_filter: Some("ack"),
            });
        }
        if self.client_tool(&f.method, &f.params) {
            return Ok(Proof {
                engine: self,
                page: &page,
                facts: &f.addressed,
                revision: &f.page.revision,
            }
            .client_command(&f.method, &f.params));
        }
        if page.failed_child_present()
            && matches!(
                f.method.as_str(),
                "Page.captureScreenshot" | "Page.startScreencast" | "Page.printToPDF"
            )
            && !bool_at(&f.addressed, "captureBlanking")
        {
            return Ok(Command::Refuse {
                reason: "resource.protected",
            });
        }
        let proof = Proof {
            engine: self,
            page: &page,
            facts: &f.addressed,
            revision: &f.page.revision,
        };
        if let Some(decision) = proof.failed_child_command(&f.method, &f.params) {
            return Ok(decision);
        }
        if !page.mixed() {
            let reply_filter = if !page.root_sealed() {
                None
            } else if let Some(filter) = super::sealed::metadata_filter(&f.method) {
                Some(filter)
            } else if let Some(filter) = super::sealed::reply_filter(&f.method) {
                Some(filter)
            } else if f.method == "Page.addScriptToEvaluateOnNewDocument" {
                Some("sealedPreload")
            } else {
                None
            };
            return Ok(Command::Allow { reply_filter });
        }
        Ok(Proof {
            engine: self,
            page: &page,
            facts: &f.addressed,
            revision: &f.page.revision,
        }
        .admit(&f.method, &f.params))
    }
}
