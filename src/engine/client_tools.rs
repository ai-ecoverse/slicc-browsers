use super::dispatch::{bool_at, keys, same, text, Proof};
use super::page::Placed;
use super::source_evidence::{script_name, RecordState, ScriptName};
use super::source_wire::{field_bool, field_str, SourceIndex};
use super::{Command, Engine, Role};
use serde_json::{json, Value};
use std::borrow::Cow;
use std::cell::OnceCell;

pub(super) fn private_reference(value: &Value, facts: &Value) -> bool {
    if facts.get("scripts").is_none() && facts.get("privateObjects").is_none() {
        return false;
    }
    fn private(v: &Value, a: &Value, depth: usize) -> bool {
        if depth > 64 {
            return true;
        }
        match v {
            Value::Object(map) => {
                text(v, "objectId")
                    .is_some_and(|id| a["privateObjects"].get(id) == Some(&Value::Bool(true)))
                    || text(v, "scriptId")
                        .is_some_and(|id| a["scripts"][id]["visibility"] == "private")
                    || map.values().any(|item| private(item, a, depth + 1))
            }
            Value::Array(items) => items.iter().any(|item| private(item, a, depth + 1)),
            _ => false,
        }
    }
    private(value, facts, 0)
}

pub(super) fn trim_private_stack(method: &str, p: &Value, c: &Value) -> Option<Value> {
    let path = match method {
        "Runtime.consoleAPICalled" => "/stackTrace",
        "Runtime.exceptionThrown" => "/exceptionDetails/stackTrace",
        _ => return None,
    };
    if !private_reference(p.pointer(path)?, c) {
        return None;
    }
    let mut out = p.clone();
    let mut stack = out.pointer_mut(path)?;
    for _ in 0..64 {
        let map = stack.as_object_mut()?;
        if let Some(frames) = map.get_mut("callFrames") {
            frames.as_array_mut()?.retain(|f| {
                text(f, "scriptId").is_none_or(|id| c["scripts"][id]["visibility"] != "private")
            });
        }
        let Some(parent) = map.get_mut("parent") else {
            break;
        };
        stack = parent;
    }
    Some(out)
}

pub(super) fn ordinary(p: &Placed<'_>) -> bool {
    !p.class.protected && !p.class.sealed && !p.failed_read && p.class.origin.is_some()
}

fn opaque(p: &Placed<'_>) -> bool {
    !p.class.protected
        && !p.class.sealed
        && !p.failed_read
        && !p.foreign_extension
        && !p.initial_document
        && p.class.role == Role::Ordinary
        && p.class.origin.is_none()
        && p.facts.security_origin.as_deref() == Some("://")
        && p.facts.unreachable_url.is_none()
}

fn opaque_child_url(url: &str) -> bool {
    matches!(url, "about:blank" | "about:srcdoc")
        || url::Url::parse(url).is_ok_and(|u| u.scheme() == "data")
}

fn stock_source(p: &Value) -> bool {
    p["source"].as_str().is_some_and(|s| {
        s.split('\n').all(|line| {
            let rest = line.trim_start_matches([' ', '\t']);
            rest.is_empty()
                || (rest.starts_with("//") && !rest.contains(['\r', '\u{2028}', '\u{2029}']))
        })
    })
}

fn unnamed_world<'p>(method: &str, p: &'p Value) -> Cow<'p, Value> {
    match p.as_object() {
        Some(o)
            if method == "Runtime.addBinding"
                && o.get("executionContextName").is_some_and(|v| v == "") =>
        {
            let mut o = o.clone();
            o.remove("executionContextName");
            Cow::Owned(Value::Object(o))
        }
        _ => Cow::Borrowed(p),
    }
}

impl Engine {
    pub(super) fn shown_resource(&self, url: &str, sheet: bool) -> bool {
        let class = self.url_class(url);
        !class.protected || sheet && matches!(class.role, Role::Seven | Role::Slicc | Role::Extra)
    }

    pub(super) fn coverage_method(&self, method: &str) -> bool {
        self.rules()
            .coverage
            .as_ref()
            .is_some_and(|c| super::has(&c.methods, method))
    }

    pub(super) fn client_tool(&self, method: &str, params: &Value) -> bool {
        let r = self.rules();
        method == "Runtime.addBinding"
            || method == "Runtime.removeBinding"
            || self.coverage_method(method)
            || r.client_startup_scripts.as_ref().is_some_and(|s| {
                super::has(&s.methods, method)
                    && !(method == "Page.addScriptToEvaluateOnNewDocument" && stock_source(params))
            })
    }
}

impl<'a> Proof<'a, '_> {
    fn document_receipt(&self, v: &Value, p: &Placed<'_>) -> bool {
        same(v, self.facts, "sessionId")
            && same(v, self.facts, "revision")
            && text(v, "frameId") == Some(p.facts.id.as_str())
            && text(v, "loaderId").is_some_and(|l| Some(l) == p.facts.loader_id.as_deref())
    }

    fn opaque_document(&self, p: &Placed<'_>) -> bool {
        opaque(p)
            && self.facts["opaqueDocuments"]
                .get(p.facts.id.as_str())
                .is_some_and(|v| self.document_receipt(v, p))
    }

    pub(super) fn opaque_root(&self, p: &Placed<'_>) -> bool {
        Some(p.facts.id.as_str()) == self.page.root
            && match p.facts.url.as_str() {
                "about:blank" => opaque(p) && self.document_receipt(&self.facts["ownedBlank"], p),
                "about:srcdoc" => self.opaque_document(p),
                _ => false,
            }
    }

    pub(super) fn opaque_root_world(&self, p: &Placed<'_>, unique: Option<&str>) -> bool {
        let receipt = match p.facts.url.as_str() {
            "about:blank" => &self.facts["ownedBlank"],
            _ => &self.facts["opaqueDocuments"][p.facts.id.as_str()],
        };
        self.opaque_root(p) && unique.is_some_and(|u| text(receipt, "uniqueId") == Some(u))
    }

    fn opaque_child(&self, p: &Placed<'_>) -> bool {
        if p.facts.parent_id.is_none()
            || !opaque_child_url(&p.facts.url)
            || !self.opaque_document(p)
        {
            return false;
        }
        let mut next = p.facts.parent_id.as_deref();
        while let Some(id) = next {
            let Some(a) = self.page.frames.get(id) else {
                return false;
            };
            if Some(id) == self.page.root {
                return ordinary(a) || self.opaque_root(a);
            }
            if !(ordinary(a) || opaque(a) && opaque_child_url(&a.facts.url)) {
                return false;
            }
            next = a.facts.parent_id.as_deref();
        }
        false
    }

    pub(super) fn opaque_source_owner(&self, p: &Placed<'_>, sheet: bool) -> bool {
        self.opaque_root(p) || sheet && self.opaque_child(p)
    }

    pub(super) fn source_owner(&self, p: &Placed<'_>, sheet: bool) -> bool {
        ordinary(p) || self.opaque_source_owner(p, sheet)
    }

    fn real_url(&self, v: &Value, empty: bool, sheet: bool) -> bool {
        v.as_str().is_some_and(|url| {
            (empty && url.is_empty())
                || (url::Url::parse(url).is_ok() && self.engine.shown_resource(url, sheet))
        })
    }

    fn final_resource(
        &self,
        r: &Value,
        field: &str,
        realm_owned: bool,
        assessed: impl FnOnce() -> bool,
    ) -> bool {
        let Some(source) = r[field].as_str() else {
            return false;
        };
        let sheet = field == "sourceURL";
        let parsed = url::Url::parse(source);
        if !source.is_empty() && (parsed.is_err() || !self.engine.shown_resource(source, sheet)) {
            return false;
        }
        match r.get("finalURL") {
            Some(url) => self.real_url(url, false, sheet),
            None if r.get("redirected").is_some() => {
                r["redirected"] == false || sheet && r["redirected"] == true
            }
            None => {
                realm_owned
                    || source.is_empty()
                    || parsed.is_ok_and(|url| match url.scheme() {
                        "data" => {
                            field == "embedderName"
                                || r["ownerNode"].as_u64().is_some_and(|id| id > 0)
                        }
                        "blob" => {
                            let origin = url.origin();
                            let shown = |o: &str| self.engine.shown_resource(o, sheet);
                            origin.is_tuple() && shown(&origin.ascii_serialization())
                        }
                        _ => false,
                    })
                    || (r.get("inlineProof").is_none() && assessed())
            }
        }
    }

    fn committed_url(&self, r: &Value) -> Option<&str> {
        let commit = self.facts["documentCommits"].get(text(r, "frameId")?)?;
        if !same(commit, r, "sessionId") || !same(commit, r, "loaderId") {
            return None;
        }
        let document = text(commit, "url")?;
        Some(document.split_once('#').map_or(document, |(url, _)| url))
    }

    fn public_script(&self, r: &Value, assessed: impl FnOnce() -> bool) -> bool {
        let proof = &r["inlineProof"];
        let inline = self.committed_url(r).is_some_and(|document| {
            r["embedderName"] == document
                && proof["documentURL"] == document
                && proof["networkFromBeforeCommit"] == true
                && proof["scriptRequestObserved"] == false
                && ["sessionId", "revision", "frameId", "loaderId"]
                    .iter()
                    .all(|k| same(proof, r, k))
        });
        let named = script_name(
            r["url"].as_str().unwrap_or_default(),
            field_str(r.get("embedderName")),
            field_bool(r.get("hasSourceURL")),
        );
        r["executionContextId"].as_u64().is_some_and(|id| id > 0)
            && match named {
                Some(ScriptName::ExplicitEmpty) => true,
                Some(ScriptName::Embedder(_)) => {
                    self.final_resource(r, "embedderName", inline, assessed)
                }
                Some(ScriptName::DisplayLabel(_)) => {
                    ["finalURL", "redirected", "inlineProof"]
                        .iter()
                        .all(|k| r.get(*k).is_none())
                        && assessed()
                }
                None => false,
            }
            && r.get("debugSymbols").is_none_or(|v| {
                v.as_array().is_some_and(|entries| {
                    entries.iter().all(|s| {
                        s.is_object()
                            && s.get("externalURL")
                                .is_none_or(|u| self.real_url(u, true, false))
                    })
                })
            })
    }

    fn public_sheet(&self, r: &Value, assessed: impl FnOnce() -> bool) -> bool {
        if matches!(text(r, "origin"), Some("inspector" | "injected")) && bool_at(r, "clientOwned")
        {
            return true;
        }
        r["isInline"] == true
            || (r["isInline"] == false
                && ((r["hasSourceURL"] == true
                    && r.get("finalURL")
                        .is_none_or(|u| self.real_url(u, false, true)))
                    || (r.get("hasSourceURL").is_none_or(|v| v == false)
                        && self.final_resource(r, "sourceURL", false, assessed))))
    }

    fn public_resource(
        &self,
        kind: &str,
        id: &str,
        want: RecordState,
        index: &OnceCell<SourceIndex<'a>>,
    ) -> Option<&Value> {
        let resource = self.facts[kind].get(id)?;
        let owner = self.owner(resource)?;
        let assessed =
            || self.assessed_source(index.get_or_init(|| self.source_index()), kind, id, want);
        (resource["visibility"] == "public"
            && !bool_at(resource, "documentLocked")
            && self.source_owner(owner, kind == "styleSheets")
            && match kind {
                "scripts" => self.public_script(resource, assessed),
                "styleSheets" => self.public_sheet(resource, assessed),
                _ => false,
            })
        .then_some(resource)
    }

    fn release_allowed(&self) -> bool {
        let a = self.facts;
        let r = &a["realm"];
        let Some(owner) = self.owner(r) else {
            return false;
        };
        if !self.realm() || !ordinary(owner) {
            return false;
        }
        let Some(host) = owner
            .class
            .origin
            .as_deref()
            .and_then(|s| url::Url::parse(s).ok())
            .and_then(|u| u.host_str().map(str::to_owned))
        else {
            return false;
        };
        let rules = self.engine.rules();
        let sensitive = rules.zones.iter().any(|z| super::under(&host, &z.domain))
            || rules.domains.iter().any(|d| super::under(&host, d))
            || rules.hosts.iter().any(|h| {
                let parent = h
                    .split_once('.')
                    .map(|(_, p)| p)
                    .filter(|p| {
                        p.contains('.') && !h.bytes().all(|b| b.is_ascii_digit() || b == b'.')
                    })
                    .unwrap_or(h);
                super::under(&host, parent)
            });
        if !sensitive {
            return true;
        }
        if !bool_at(r, "originAgentCluster") {
            return false;
        }
        let response = &a["documentResponse"];
        ["sessionId", "revision", "frameId", "loaderId", "uniqueId"]
            .iter()
            .all(|k| same(r, response, k))
            && response["headers"].as_object().is_some_and(|headers| {
                headers.iter().all(|(k, v)| {
                    !k.eq_ignore_ascii_case("Origin-Agent-Cluster")
                        || v.as_str().is_some_and(|s| s.trim() == "?1")
                })
            })
    }

    fn binding_name_available(&self, params: &Value) -> bool {
        let Some(name) = text(params, "name") else {
            return false;
        };
        let Some(policy) = self.engine.rules().client_startup_scripts.as_ref() else {
            return false;
        };
        let check = &self.facts["bindingNameCheck"];
        let realm = &self.facts["realm"];
        !policy.reserved_binding_names.is_empty()
            && !super::has(&policy.reserved_binding_names, name)
            && !matches!(name, "fetch" | "XMLHttpRequest" | "__proto__")
            && check["name"] == name
            && bool_at(check, "absent")
            && self.realm()
            && self.owner(realm).is_some_and(ordinary)
            && ["sessionId", "revision", "frameId", "loaderId", "uniqueId"]
                .iter()
                .all(|k| same(check, realm, k))
    }

    pub(super) fn binding_event(&self, p: &Value) -> bool {
        let r = &self.facts["realm"];
        let Some(name) = text(p, "name") else {
            return false;
        };
        let binding = &self.facts["installedBindings"][name];
        bool_at(binding, "acknowledged")
            && self.owner(r).is_some_and(ordinary)
            && bool_at(self.facts, "startupReleased")
            && ["sessionId", "frameId", "loaderId", "uniqueId", "revision"]
                .iter()
                .all(|key| same(r, binding, key))
            && (!bool_at(self.facts, "queued")
                || same(r, &self.facts["observed"], "uniqueId")
                    && bool_at(&self.facts["observed"], "startupReleased")
                    && same(binding, &self.facts["observed"], "bindingGeneration"))
    }

    pub(super) fn resource_event(&self, method: &str, p: &Value) -> bool {
        match method {
            "Debugger.scriptParsed" | "Debugger.scriptFailedToParse" => text(p, "scriptId")
                .and_then(|id| {
                    self.public_resource("scripts", id, RecordState::Announcement, &OnceCell::new())
                })
                .is_some_and(|r| {
                    (!self.routed() && self.facts.get("realm").is_none()
                        || same(r, &self.facts["realm"], "frameId"))
                        && r["executionContextId"] == p["executionContextId"]
                        && r["url"] == p["url"]
                        && r["embedderName"] == p["embedderName"]
                        && r.get("debugSymbols") == p.get("debugSymbols")
                }),
            "CSS.styleSheetAdded" => {
                let h = &p["header"];
                text(h, "styleSheetId")
                    .and_then(|id| {
                        self.public_resource(
                            "styleSheets",
                            id,
                            RecordState::Announcement,
                            &OnceCell::new(),
                        )
                    })
                    .is_some_and(|r| {
                        same(r, h, "frameId")
                            && r.get("ownerNode")
                                .is_none_or(|node| h.get("ownerNode") == Some(node))
                            && ["sourceURL", "isInline", "hasSourceURL", "origin"]
                                .iter()
                                .all(|k| r.get(*k) == h.get(*k))
                    })
            }
            _ => false,
        }
    }

    pub(super) fn client_command(&self, method: &str, params: &Value) -> Command {
        let scoped = unnamed_world(method, params);
        let p = scoped.as_ref();
        let a = self.facts;
        let r = &a["realm"];
        let deny = Command::Refuse {
            reason: "surface.protected",
        };
        if !self.current()
            || a["level"] == "browser"
            || !self.root()
            || !self.owner(&a["frame"]).is_some_and(|p| {
                ordinary(p) || self.engine.coverage_method(method) && self.opaque_root(p)
            })
            || self.page.missing_placement()
        {
            return deny;
        }
        if method == "Page.addScriptToEvaluateOnNewDocument"
            && bool_at(a, "startupRelease")
            && !self.release_allowed()
        {
            return deny;
        }
        if method == "Runtime.addBinding" && !self.binding_name_available(p) {
            return deny;
        }
        let filter = match method {
            "Page.addScriptToEvaluateOnNewDocument"
                if matches!(text(a, "startupMode"), Some("guardInstalled" | "prefixed"))
                    && keys(
                        p,
                        "source worldName? runImmediately? includeCommandLineAPI?",
                    )
                    && p["source"].is_string()
                    && p.get("runImmediately").is_none_or(|v| v == false)
                    && p.get("includeCommandLineAPI").is_none_or(|v| v == false)
                    && text(a, "clientScriptIdentifier").is_some() =>
            {
                "clientScriptIdentifier"
            }
            "Runtime.addBinding"
                if keys(p, "name") && text(p, "name").is_some() && bool_at(a, "bindingScoped") =>
            {
                "emulateBinding"
            }
            "Runtime.addBinding"
                if keys(p, "name executionContextName")
                    && text(p, "name").is_some()
                    && text(p, "executionContextName").is_some()
                    && bool_at(a, "bindingScoped") =>
            {
                "emulateBinding"
            }
            "Runtime.removeBinding"
                if keys(p, "name") && text(p, "name").is_some() && bool_at(a, "bindingScoped") =>
            {
                "removeBinding"
            }
            "Runtime.addBinding"
                if keys(p, "name executionContextId")
                    && text(p, "name").is_some()
                    && self.realm()
                    && self.owner(r).is_some_and(ordinary)
                    && p["executionContextId"] == r["id"] =>
            {
                "ack"
            }
            "Debugger.getScriptSource"
                if keys(p, "scriptId")
                    && text(p, "scriptId")
                        .and_then(|id| {
                            self.public_resource(
                                "scripts",
                                id,
                                RecordState::Published,
                                &OnceCell::new(),
                            )
                        })
                        .is_some() =>
            {
                "publicScriptSource"
            }
            "Debugger.setSkipAllPauses" if keys(p, "skip") && p["skip"] == true => "ack",
            "Debugger.setBreakpointsActive" if keys(p, "active") && p["active"] == false => "ack",
            "Profiler.startPreciseCoverage"
                if keys(p, "callCount? detailed? allowTriggeredUpdates?")
                    && p.as_object()
                        .is_some_and(|o| o.values().all(Value::is_boolean)) =>
            {
                "coverageStart"
            }
            "Profiler.stopPreciseCoverage" | "CSS.startRuleUsageTracking" if keys(p, "") => "ack",
            "Profiler.takePreciseCoverage" if keys(p, "") => "scripts",
            "CSS.takeCoverageDelta" | "CSS.stopRuleUsageTracking" if keys(p, "") => "styleSheets",
            _ => return deny,
        };
        Command::Allow {
            reply_filter: Some(filter),
        }
    }

    pub(super) fn client_reply(&self, method: &str, params: &Value, v: &Value) -> Option<Value> {
        let Command::Allow {
            reply_filter: Some(filter),
        } = self.client_command(method, params)
        else {
            return None;
        };
        Some(match filter {
            "clientScriptIdentifier" => {
                json!({"identifier":text(self.facts,"clientScriptIdentifier")?})
            }
            "ack" | "emulateBinding" | "removeBinding" => json!({}),
            "publicScriptSource" => {
                let mut out = json!({"scriptSource":v["scriptSource"].as_str()?});
                if let Some(bytes) = v.get("bytecode") {
                    out["bytecode"] = json!(bytes.as_str()?);
                }
                out
            }
            "coverageStart" => {
                v["timestamp"].as_f64()?;
                json!({"timestamp": v["timestamp"]})
            }
            _ => {
                let (list, key) = match method {
                    "Profiler.takePreciseCoverage" => ("result", "scriptId"),
                    "CSS.takeCoverageDelta" => ("coverage", "styleSheetId"),
                    "CSS.stopRuleUsageTracking" => ("ruleUsage", "styleSheetId"),
                    _ => return None,
                };
                let index = OnceCell::new();
                let mut out = json!({});
                if list != "ruleUsage" {
                    v["timestamp"].as_f64()?;
                    out["timestamp"] = v["timestamp"].clone();
                }
                out[list] = Value::Array(
                    v[list]
                        .as_array()?
                        .iter()
                        .filter(|row| {
                            text(row, key)
                                .and_then(|id| {
                                    self.public_resource(filter, id, RecordState::Published, &index)
                                })
                                .is_some_and(|r| key != "scriptId" || row["url"] == r["url"])
                        })
                        .cloned()
                        .collect(),
                );
                out
            }
        })
    }
}
