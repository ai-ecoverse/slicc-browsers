use super::dispatch::{
    bool_at, keys, rule, same, text, DispatchFacts, MappedDispatchFacts, Proof, EVENTS,
};
use super::reply::NormalizedReply;
use super::{Engine, Observation, ReadFrameFacts, Reply, TargetFacts};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum Event {
    Pass,
    Drop,
    Internal,
    Rewrite { params: Value },
}

impl Proof<'_, '_> {
    fn context_event(&self, method: &str, class: &str, p: &Value) -> bool {
        let c = self.facts;
        let r = &c["realm"];
        let worker = self.worker_realm(r);
        if !self.current()
            || !(worker
                || text(r, "frameId")
                    .and_then(|id| self.page.frames.get(id))
                    .is_some_and(|frame| {
                        self.root_context(frame).unwrap_or_else(|| {
                            self.owner(r)
                                .is_some_and(|owner| self.realm_in(owner, true))
                        })
                    })
                    && self.ordinary_event_frame(&r["frameId"], false)
                    && self
                        .anchor()
                        .is_some_and(|id| self.ordinary_event_frame(&Value::from(id), false)))
            || c.get("observed").is_some_and(|at| {
                let ids: &[&str] = if worker {
                    &["targetId", "uniqueId"]
                } else {
                    &["frameId", "loaderId", "uniqueId"]
                };
                ids.iter().any(|key| !same(at, r, key))
            })
        {
            return false;
        }
        if class == "created" {
            let realm = &p["context"];
            return same(realm, r, "uniqueId")
                && realm["id"] == r["id"]
                && realm["origin"] == r["origin"]
                && if worker {
                    realm.get("auxData").is_none_or(Value::is_object)
                        && realm["auxData"].get("frameId").is_none()
                        && realm["auxData"].get("isDefault").is_none_or(|v| v == true)
                } else {
                    realm["auxData"]["isDefault"] == r["isDefault"]
                        && same(&realm["auxData"], r, "frameId")
                };
        }
        let id = if class == "exception" {
            &p["exceptionDetails"]
        } else {
            p
        };
        bool_at(r, "published")
            && (!bool_at(c, "queued")
                || !self.routed() && c["observed"].get("published").is_none()
                || bool_at(&c["observed"], "published"))
            && if matches!(class, "revoked" | "profile") {
                let source = &c["contentSource"];
                let key = if class == "revoked" {
                    "exceptionId"
                } else {
                    "id"
                };
                let ids: &[&str] = if worker {
                    &["targetId"]
                } else {
                    &["frameId", "loaderId"]
                };
                source["method"] == method
                    && (if key == "id" {
                        text(p, key).is_some()
                    } else {
                        p[key].is_u64()
                    })
                    && source[key] == p[key]
                    && ["sessionId", "revision", "uniqueId"]
                        .iter()
                        .chain(ids)
                        .all(|k| same(source, r, k))
            } else {
                id["executionContextId"] == r["id"]
            }
            && match class {
                "destroyed" => text(p, "executionContextUniqueId") == text(r, "uniqueId"),
                "script" | "failedScript" => self.resource_event(method, p),
                _ => {
                    method != "Runtime.bindingCalled"
                        || !bool_at(c, "startupBinding")
                        || self.binding_event(p)
                }
            }
    }
}

impl Engine {
    pub(super) fn event_urls(&self, params: &Value) -> bool {
        let mut stack = vec![params];
        while let Some(v) = stack.pop() {
            match v {
                Value::Array(a) => stack.extend(a),
                Value::Object(o) => {
                    for (k, v) in o {
                        if matches!(k.as_str(), "url" | "documentURL" | "referrer" | "origin")
                            && v.as_str().is_some_and(|s| self.url(s))
                        {
                            return false;
                        }
                        stack.push(v);
                    }
                }
                _ => (),
            }
        }
        true
    }
    fn plain_child(&self, proof: &Proof<'_, '_>, p: &Value, attach: bool) -> Option<bool> {
        let c = proof.facts;
        let child = &c["child"];
        let session = text(p, "sessionId")?;
        let bound = proof.current()
            && text(child, "sessionId") == Some(session)
            && text(child, "parentSessionId") == text(c, "sessionId")
            && same(child, c, "revision")
            && text(child, "targetId").is_some()
            && p.get("targetId").is_none_or(|id| id == &child["targetId"]);
        let reported = p.get("targetInfo");
        if reported.is_some_and(|v| !v.is_object()) {
            return None;
        }
        let retained = child
            .get("targetInfo")
            .filter(|info| bound && same(info, child, "targetId"));
        let Some(info) = reported
            .filter(|v| v.as_object().is_some_and(|o| !o.is_empty()))
            .or(retained)
        else {
            let state = if attach {
                "attached"
            } else {
                "retiredOrdinary"
            };
            return Some(bound && child["visibility"] == "public" && child["state"] == state);
        };
        if p.get("targetId").is_some_and(|id| id != &info["targetId"]) {
            return None;
        }
        let mut read = ReadFrameFacts::deserialize(info).ok()?;
        let facts = &mut read.frame;
        match facts.target.kind.as_deref() {
            Some("shared_worker" | "service_worker") => {
                text(info, "url")?;
                let target = TargetFacts {
                    url: std::mem::take(&mut facts.target.url),
                    kind: facts.target.kind.take(),
                    ..Default::default()
                };
                return Some(!self.target_class(&target).protected);
            }
            Some("worker") if facts.target.url.is_empty() => {
                let own = self.frame_class(facts);
                if own.protected || own.origin.is_some() {
                    return Some(!own.protected);
                }
                if !(proof.current() && matches!(text(c, "level"), Some("page" | "child"))) {
                    return None;
                }
                facts.target.context_origin = Some(proof.owner(&c["frame"])?.origin().to_owned());
            }
            _ if (info.get("url").is_none()
                || (facts.target.url.is_empty() && facts.target.kind.is_none()))
                && facts.security_origin.is_none()
                && facts.target.context_origin.is_none() =>
            {
                return None
            }
            _ => (),
        }
        let placed = text(info, "targetId").and_then(|id| {
            if bound && text(child, "targetId") == Some(id) {
                if let Some(frame) = text(child, "frameId").and_then(|id| proof.page.frames.get(id))
                {
                    return Some(frame).filter(|p| {
                        text(child, "loaderId")
                            .is_some_and(|l| p.facts.loader_id.as_deref() == Some(l))
                    });
                }
            }
            proof.page.frames.get(id)
        });
        self.apply_error_document(
            &mut facts.target.url,
            &mut facts.target.unreachable_url,
            placed.map(|p| p.facts),
        );
        Some(!self.target_document_class(&read).protected)
    }

    fn sealed_content_event(&self, method: &str) -> bool {
        let domain = method.split_once('.').map(|(domain, _)| domain);
        self.rules().sealed_events.iter().flatten().any(|rule| {
            rule == method || rule.strip_suffix(".*").is_some_and(|d| Some(d) == domain)
        })
    }

    pub fn event(&self, f: &DispatchFacts) -> Result<Event, String> {
        self.mapped_event(&f.clone().into())
    }
    pub fn mapped_event(&self, f: &MappedDispatchFacts) -> Result<Event, String> {
        let mut page = self.partition(
            &f.page,
            bool_at(&f.context, "documentLocked")
                || bool_at(&f.context["observed"], "documentLocked"),
        )?;
        page.unplaced_child = bool_at(&f.context, "unplacedChild");
        if f.method.is_empty() || !f.params.is_object() {
            return Err("invalid event facts".into());
        }
        if super::sealed::legacy_projector(f, page.root_sealed()) {
            return Ok(
                if !page.protected_root()
                    && !self.protected_storage_carrier(&f.method, &f.params)
                    && (!page.frames.is_empty()
                        || self.retained_request(&f.method, &f.params, &f.context))
                {
                    super::project_sealed_payload(&f.method, &f.params)
                        .map_or(Event::Drop, |params| Event::Rewrite { params })
                } else {
                    Event::Drop
                },
            );
        }
        if page.root.is_none() && f.context["level"] == "child" {
            let anchor =
                text(&f.context["eventRoute"], "frameId").or_else(|| text(&f.context, "targetId"));
            if let Some((id, local)) = anchor.and_then(|id| page.frames.get_key_value(id)) {
                if local
                    .facts
                    .parent_id
                    .as_deref()
                    .is_some_and(|p| !page.frames.contains_key(p))
                    && page.frames.values().all(|f| {
                        std::iter::successors(Some(f), |p| {
                            page.frames.get(p.facts.parent_id.as_deref()?)
                        })
                        .any(|f| f.facts.id == **id)
                    })
                {
                    page.root = Some(id);
                }
            }
        }
        let proof = Proof {
            engine: self,
            page: &page,
            facts: &f.context,
            revision: &f.page.revision,
        };
        if !proof.routed() || proof.event_route(&f.method) {
            let stackless = f
                .params
                .as_object()
                .filter(|fields| f.method == "Page.frameAttached" && fields.contains_key("stack"))
                .map(|fields| {
                    let mut fields = fields.clone();
                    fields.remove("stack");
                    Value::Object(fields)
                });
            let params = stackless.as_ref().unwrap_or(&f.params);
            let decision = self.routed_event(f, &proof, params)?;
            if matches!(decision, Event::Drop | Event::Internal)
                || proof.event_claims(&f.method, params, matches!(decision, Event::Rewrite { .. }))
            {
                if let (Event::Pass, Some(params)) = (&decision, stackless) {
                    if !proof.frame_transition(&f.method, &f.params)
                        || super::client_tools::private_reference(&f.params["stack"], proof.facts)
                        || !proof.event_claims(&f.method, &f.params, false)
                    {
                        return Ok(Event::Rewrite { params });
                    }
                }
                return Ok(decision);
            }
        }
        Ok(match f.method.as_str() {
            "Fetch.requestPaused" | "Fetch.authRequired" | "Debugger.paused" => Event::Internal,
            _ => Event::Drop,
        })
    }

    fn routed_event(
        &self,
        f: &MappedDispatchFacts,
        proof: &Proof<'_, '_>,
        params: &Value,
    ) -> Result<Event, String> {
        let page = proof.page;
        let c = proof.facts;
        let cleaned = super::client_tools::trim_private_stack(&f.method, params, c);
        let p = cleaned.as_ref().unwrap_or(params);
        let pause = matches!(
            f.method.as_str(),
            "Fetch.requestPaused" | "Fetch.authRequired"
        );
        if page.failed_child_present()
            && c["level"] == "child"
            && f.method == "Runtime.executionContextCreated"
            && !(proof.routed()
                && proof.event_route(&f.method)
                && c["eventRoute"]["kind"] == "attached"
                && text(c, "targetId")
                    .and_then(|id| page.mapped_target(id))
                    .is_some_and(|owner| {
                        Some(owner.facts.id.as_str()) == proof.anchor()
                            && text(&c["frame"], "frameId") == proof.anchor()
                            && text(&c["realm"], "frameId") == proof.anchor()
                            && page.ordinary_path(owner)
                            && !page.below_failed_child(owner)
                    }))
        {
            return Ok(Event::Drop);
        }
        if let Some((scoped, context)) = page.ordinary_sibling_page(&f.page, c, &f.method) {
            if page.names_failed(p, 0) {
                return Ok(Event::Drop);
            }
            return self.mapped_event(&MappedDispatchFacts {
                page: scoped,
                context,
                ..f.clone()
            });
        }
        if let Some(scoped) = page.child_page(&f.page, c) {
            if f.method.starts_with("Target.")
                || f.method.starts_with("Page.frame")
                || f.method == "Page.navigatedWithinDocument"
            {
                return Ok(Event::Drop);
            }
            return self.mapped_event(&MappedDispatchFacts {
                page: scoped,
                ..f.clone()
            });
        }
        if f.method == "Page.screencastFrame"
            && bool_at(&c["observed"], "failedChild")
            && !page.failed_child_present()
        {
            return Ok(Event::Drop);
        }
        let private_pause = f.method == "Debugger.paused"
            && (bool_at(c, "guardPrivate") || super::client_tools::private_reference(p, c));
        let withhold = || {
            if pause || private_pause {
                Event::Internal
            } else {
                Event::Drop
            }
        };
        let private_destination = |u: &Value| {
            u.as_str()
                .is_some_and(|url| !url.is_empty() && self.url(url))
        };
        if pause
            && (private_destination(&p["request"]["url"])
                || private_destination(&p["authChallenge"]["origin"])
                || private_destination(&c["request"]["url"])
                || (bool_at(&c["request"], "privateResponse")
                    && text(&c["request"], "overrideUrl").is_some()
                    && text(p, "networkId")
                        .is_some_and(|id| Some(id) == text(&c["request"], "requestId"))))
        {
            return Ok(Event::Internal);
        }
        if super::sealed::matching_request(&f.method, p, &c["request"])
            && text(&c["request"], "overrideUrl").is_some()
        {
            let private = |value: &Value| value.as_str().is_none_or(|url| !self.ordinary_http(url));
            if bool_at(&c["request"], "privateResponse")
                || (f.method == "Network.responseReceived" && private(&p["response"]["url"]))
                || (f.method == "Network.requestWillBeSent"
                    && (private(&p["request"]["url"])
                        || p.get("redirectResponse")
                            .is_some_and(|r| private(&r["url"]))))
                || f.method.ends_with("ExtraInfo")
                || f.method == "Network.responseReceivedEarlyHints"
            {
                return Ok(Event::Drop);
            }
        }
        let recovery_pause = page.root_sealed() && pause && proof.recovery_pause(&f.method, p);
        let routed_child = matches!(
            f.method.as_str(),
            "Target.attachedToTarget" | "Target.detachedFromTarget"
        );
        let sealed_notice = matches!(
            f.method.as_str(),
            "Target.attachedToTarget" | "Target.targetCreated" | "Target.targetInfoChanged"
        ) && text(&p["targetInfo"], "targetId")
            .is_some_and(|id| page.failed_target(id));
        if page.protected_root()
            || page.hidden_session(c)
            || (routed_child
                && !sealed_notice
                && [
                    &c["child"]["targetId"],
                    &c["child"]["frameId"],
                    &p["targetInfo"]["targetId"],
                    &p["targetId"],
                ]
                .into_iter()
                .filter_map(Value::as_str)
                .any(|id| page.hidden_child_id(id) || page.covered_target(id)))
            || bool_at(c, "guardPrivate")
            || super::client_tools::private_reference(p, c)
            || f.method == "Profiler.preciseCoverageDeltaUpdate"
            || (f.method == "Runtime.bindingCalled"
                && bool_at(c, "startupBinding")
                && (!bool_at(c, "startupReleased")
                    || (bool_at(c, "queued") && !bool_at(&c["observed"], "startupReleased"))))
            || (f.method == "Runtime.bindingCalled"
                && c.get("startupReleased").is_some_and(|v| v != true))
            || ((page.root_sealed()
                || bool_at(c, "documentLocked")
                || bool_at(&c["observed"], "documentLocked"))
                && ((pause && !recovery_pause)
                    || self.sealed_content_event(&f.method)
                    || matches!(
                        f.method.as_str(),
                        "Page.downloadWillBegin"
                            | "Browser.downloadWillBegin"
                            | "Page.windowOpen"
                            | "Page.frameScheduledNavigation"
                    )))
            || c.get("visibility").is_some_and(|s| s != "public")
            || (routed_child && c["child"].get("visibility").is_some_and(|s| s != "public"))
        {
            return Ok(withhold());
        }
        if self.extension_refusal(page, &f.method).is_some() {
            return Ok(withhold());
        }
        if self.protected_storage_carrier(&f.method, p) {
            return Ok(Event::Drop);
        }
        let mixed = page.mixed();
        if page.stale_positive(c["observed"]["protectedGeneration"].as_u64()) {
            return Ok(withhold());
        }
        let sealed_sibling_dialog = f.method == "Page.javascriptDialogOpening"
            && page.root_sealed()
            && page.failed_child_present();
        if (bool_at(c, "queued") || sealed_sibling_dialog) && c.get("observed").is_none() {
            return Ok(withhold());
        }
        if proof.retired_detach(&f.method, p)
            && !page.names_failed(p, 0)
            && !page.names_failed(&c["eventArrival"]["frame"], 0)
            && (!bool_at(c, "queued")
                || same(&c["observed"], c, "sessionId")
                    && same(&c["observed"], &c["eventArrival"], "revision"))
        {
            return Ok(Event::Pass);
        }
        if let Some(at) = c.get("observed") {
            let sealed_dialog_composition = !mixed
                && at["mixed"] == true
                && sealed_sibling_dialog
                && proof.routed()
                && proof.event_route(&f.method)
                && proof.anchor() == page.root
                && text(p, "frameId") == page.root
                && !page.unplaced_child
                && !page.missing_placement()
                && page.frames.values().any(|child| {
                    child.failed_child && child.class.sealed && page.complete_path(child)
                });
            if (at["mixed"].as_bool() != Some(mixed) && !sealed_dialog_composition)
                || !same(c, at, "sessionId")
                || !same(c, at, "revision")
                || text(at, "revision") != f.page.revision.as_deref()
            {
                return Ok(withhold());
            }
        }
        if page.failed_child_present() && !proof.visible_iframe(&p["targetInfo"]) {
            return Ok(Event::Drop);
        }
        if sealed_notice {
            if !proof.current()
                || (routed_child
                    && !(same(&c["child"], p, "sessionId")
                        && c["child"]["parentSessionId"] == c["sessionId"]
                        && same(c, &c["child"], "revision")
                        && same(&c["child"], &p["targetInfo"], "targetId")
                        && c["child"]["state"] == "attached"
                        && page
                            .target_frame(text(&p["targetInfo"], "targetId").unwrap_or_default())
                            .is_some_and(|placed| {
                                text(&c["child"], "frameId") == Some(placed.facts.id.as_str())
                                    && text(&c["child"], "loaderId").is_some_and(|id| {
                                        Some(id) == placed.facts.loader_id.as_deref()
                                    })
                            })
                        && c["child"]["visibility"] == "public"))
            {
                return Ok(Event::Drop);
            }
            let Some(info) = page.failed_metadata(&p["targetInfo"]) else {
                return Ok(Event::Drop);
            };
            let mut params = serde_json::json!({"targetInfo":info});
            if routed_child {
                params["sessionId"] = p["sessionId"].clone();
                if let Some(wait) = p["waitingForDebugger"].as_bool() {
                    params["waitingForDebugger"] = wait.into();
                }
            }
            return Ok(Event::Rewrite { params });
        }
        if (page.failed_child_present() || bool_at(&c["observed"], "failedChild"))
            && (["Log.", "Console."].iter().any(|d| f.method.starts_with(d))
                || f.method == "Runtime.consoleAPICalled"
                || [
                    &p["frameId"],
                    &p["frame"]["id"],
                    &p["targetInfo"]["targetId"],
                    &p["targetId"],
                    &c["frame"]["frameId"],
                ]
                .into_iter()
                .filter_map(Value::as_str)
                .any(|id| page.hidden_child_id(id) || page.covered_target(id)))
        {
            return Ok(withhold());
        }
        if matches!(f.method.as_str(), "Console.messageAdded" | "Log.entryAdded")
            && !proof.unattributed_log(p)
        {
            return Ok(Event::Drop);
        }
        if let Some(root) = page
            .root
            .and_then(|id| page.frames.get(id))
            .filter(|r| r.class.sealed && (!mixed || bool_at(&c["observed"], "mixed")))
        {
            if matches!(
                f.method.as_str(),
                "Page.frameNavigated" | "Page.documentOpened"
            ) && text(&p["frame"], "id") != page.root
            {
                return Ok(Event::Drop);
            }
            if super::sealed::frame_notice(&f.method) {
                let child = text(p, "frameId") != page.root;
                if child && !proof.ordinary_event_frame(&p["frameId"], false) {
                    return Ok(Event::Drop);
                }
                return Ok(super::sealed::notice(&f.method, p, root.origin(), child)
                    .map_or(Event::Drop, |params| Event::Rewrite { params }));
            }
            if let Some(params) = super::project_sealed_payload(&f.method, p) {
                return Ok(Event::Rewrite { params });
            }
        }
        let container = match f.method.split_once('.') {
            Some(("Page", _)) => Some("frame"),
            Some(("Target", _)) => Some("targetInfo"),
            _ => None,
        };
        let delivery = || {
            if self.retained_request(&f.method, p, c) {
                if let Some(params) = super::project_sealed_payload(&f.method, p) {
                    return Event::Rewrite { params };
                }
            }
            let Some(key) = container else {
                return cleaned
                    .as_ref()
                    .map_or(Event::Pass, |params| Event::Rewrite {
                        params: params.clone(),
                    });
            };
            let bound = |raw: &Value| {
                let id = if key == "frame" {
                    text(raw, "id").or_else(|| text(raw, "frameId"))
                } else {
                    text(raw, "targetId").and_then(|target| {
                        if text(&c["child"], "targetId") == Some(target) {
                            text(&c["child"], "frameId")
                        } else {
                            Some(target)
                        }
                    })
                };
                page.frames.get(id?)
            };
            let candidate = |raw: &Value| {
                raw.get("unreachableUrl").is_some()
                    || bound(raw).is_some_and(|f| {
                        (raw.get("url").is_some() && f.facts.unreachable_url.is_some())
                            || (key == "targetInfo" && f.class.sealed)
                    })
            };
            if !candidate(p) && !p.get(key).is_some_and(candidate) {
                return Event::Pass;
            }
            let mut params = p.clone();
            let mut changed = false;
            if let Some(raw) = params.get_mut(key) {
                let owner = bound(raw);
                changed = self.redact_failed(raw, owner.map(|p| p.facts));
                if let Some(p) = owner.filter(|p| key == "targetInfo" && p.class.sealed) {
                    for k in ["url", "title"] {
                        if let Some(v) = raw.get_mut(k) {
                            if *v != p.origin() {
                                *v = Value::String(p.origin().into());
                                changed = true;
                            }
                        }
                    }
                }
            }
            changed |= self.redact_failed(&mut params, bound(p).map(|p| p.facts));
            if changed {
                Event::Rewrite { params }
            } else {
                Event::Pass
            }
        };
        if f.method == "Runtime.executionContextsCleared"
            && !(keys(p, "")
                && (proof
                    .anchor()
                    .is_some_and(|id| proof.ordinary_event_frame(&Value::from(id), false))
                    || page.frames.is_empty() && proof.ordinary_worker(&c["targetId"])))
        {
            return Ok(Event::Drop);
        }
        let event_rule = match f.method.as_str() {
            "Debugger.scriptParsed" => Some(("script", "")),
            "Debugger.scriptFailedToParse" => Some(("failedScript", "")),
            "Runtime.exceptionRevoked" => Some(("revoked", "")),
            "Profiler.consoleProfileStarted" | "Profiler.consoleProfileFinished" => {
                Some(("profile", ""))
            }
            _ => rule(EVENTS, &f.method),
        };
        if let Some((
            class @ ("created" | "destroyed" | "realm" | "exception" | "script" | "failedScript"
            | "revoked" | "profile"),
            _,
        )) = event_rule
        {
            if !proof.routed() && !mixed && c.get("realm").is_none() {
                let projection = match f.method.as_str() {
                    "Debugger.scriptParsed" => {
                        proof.current() && proof.resource_event(&f.method, p)
                    }
                    "Runtime.consoleAPICalled" | "Runtime.exceptionThrown" => {
                        cleaned.is_some() && keys(c, "scripts privateObjects guardPrivate?")
                            || c["documentLocked"] == false
                                && p.as_object().is_some_and(|o| o.is_empty())
                    }
                    _ => false,
                };
                if projection {
                    return Ok(delivery());
                }
            }
            return Ok(
                if (!mixed || (class != "failedScript" && bool_at(&c["observed"], "mixed")))
                    && proof.context_event(&f.method, class, p)
                {
                    delivery()
                } else {
                    Event::Drop
                },
            );
        }
        if f.method == "CSS.styleSheetAdded" {
            return Ok(
                if proof.current()
                    && (!mixed || bool_at(&c["observed"], "mixed"))
                    && proof.resource_event(&f.method, p)
                {
                    delivery()
                } else {
                    Event::Drop
                },
            );
        }
        if !page.failed_child_present()
            && mixed
            && proof.current()
            && bool_at(&c["observed"], "mixed")
            && c["eventArrival"]["method"] == f.method
            && proof.frame_transition(&f.method, p)
        {
            return Ok(delivery());
        }
        if !page.needs_projection()
            || (!mixed
                && !page.root_sealed()
                && (routed_child
                    || (c["level"] == "browser"
                        && proof.current()
                        && matches!(
                            f.method.as_str(),
                            "Target.targetCreated" | "Target.targetInfoChanged"
                        )
                        && !page.names_failed(p, 0)
                        && self.event_urls(p))
                    || (proof.ordinary_root_event(&f.method, p) && self.event_urls(p))))
        {
            if recovery_pause {
                return Ok(Event::Rewrite {
                    params: proof.projected_recovery(p, f.method == "Fetch.authRequired"),
                });
            }
            if routed_child
                && self.plain_child(proof, p, f.method == "Target.attachedToTarget") != Some(true)
            {
                return Ok(Event::Drop);
            }
            return Ok(delivery());
        }
        if !proof.current() || c["observed"]["mixed"].as_bool() != Some(mixed) {
            return Ok(withhold());
        }
        let Some((class, arg)) = event_rule else {
            return Ok(Event::Drop);
        };
        let req = &c["request"];
        let child = &c["child"];
        let child_session = || {
            text(child, "sessionId").is_some_and(|id| text(p, "sessionId") == Some(id))
                && text(child, "parentSessionId") == text(c, "sessionId")
                && same(c, child, "revision")
                && child["visibility"] == "public"
        };
        let observed = &c["observed"];
        let observed_owner = |owner: &Value| {
            same(observed, owner, "sessionId")
                && same(observed, owner, "frameId")
                && same(observed, owner, "loaderId")
        };
        if !same(observed, c, "sessionId") {
            return Ok(withhold());
        }
        let attributed = match class {
            "empty" => {
                keys(p, "") && observed_owner(&c["frame"]) && proof.owner(&c["frame"]).is_some()
            }
            "frame" => {
                let owner = &c["frame"];
                let raw = &p["frame"];
                if !observed_owner(owner)
                    || proof.owner(owner).is_none()
                    || text(raw, "id") != text(owner, "frameId")
                    || !same(raw, owner, "loaderId")
                    || self.carrier_protected(raw, proof.owner(owner).map(|p| p.facts))
                {
                    return Ok(Event::Drop);
                }
                true
            }
            "notice" => {
                let owner = &c["frame"];
                observed_owner(owner)
                    && proof.owner(owner).is_some()
                    && keys(p, arg)
                    && p.get("frameId").is_none_or(|_| same(p, owner, "frameId"))
                    && p.get("loaderId").is_none_or(|_| same(p, owner, "loaderId"))
                    && p.get("timestamp").is_none_or(Value::is_number)
                    && p.get("name").is_none_or(|v| v.is_string())
                    && p.get("reason")
                        .is_none_or(|v| matches!(v.as_str(), Some("remove" | "swap")))
                    && p.get("parentFrameId").is_none_or(|v| {
                        proof.owner(owner).is_some_and(|o| {
                            v.as_str().is_some() && v.as_str() == o.facts.parent_id.as_deref()
                        })
                    })
            }
            "finished" => {
                observed_owner(req)
                    && same(observed, req, "generation")
                    && proof.request(p, "network")
                    && keys(p, arg)
                    && p["timestamp"].is_number()
                    && p.get("encodedDataLength").is_none_or(Value::is_number)
            }
            "network" => {
                observed_owner(req)
                    && same(observed, req, "generation")
                    && self.event_urls(p)
                    && proof.request(p, "network")
                    && same(req, p, "loaderId")
                    && same(req, p, "frameId")
                    && same(req, &p[arg], "url")
            }
            "fetch" | "auth" => {
                observed_owner(req)
                    && same(observed, req, "generation")
                    && self.event_urls(p)
                    && proof.request(p, "fetch")
                    && same(req, p, "frameId")
                    && same(req, &p["request"], "url")
                    && (if class == "auth" {
                        req["stage"] == "auth"
                    } else if p.get("responseStatusCode").is_some()
                        || p.get("responseErrorReason").is_some()
                    {
                        req["stage"] == "response"
                    } else {
                        req["stage"] == "request"
                    })
            }
            "attach" => {
                child_session()
                    && text(observed, "childSessionId") == text(child, "sessionId")
                    && observed_owner(&c["frame"])
                    && child["state"] == "attached"
                    && text(child, "targetId")
                        .is_some_and(|id| text(&p["targetInfo"], "targetId") == Some(id))
                    && proof.owner(&c["frame"]).is_some()
                    && same(child, &c["frame"], "frameId")
                    && same(child, &c["frame"], "loaderId")
                    && !self.carrier_protected(
                        &p["targetInfo"],
                        proof.owner(&c["frame"]).map(|p| p.facts),
                    )
            }
            "detach" => {
                child_session()
                    && text(observed, "childSessionId") == text(child, "sessionId")
                    && child["state"] == "retiredOrdinary"
                    && p.get("targetId").is_none_or(|v| v == &child["targetId"])
            }
            "pixels" => {
                let projected = self.measured_observed(
                    NormalizedReply {
                        observed_generation: c["observed"]["protectedGeneration"].as_u64(),
                        backend_error: None,
                        method: f.method.clone(),
                        params: c["screencastParams"].clone(),
                        result: p.clone(),
                        page: f.page.clone(),
                        observed: Some(Observation {
                            revision: f.page.revision.clone().unwrap_or_default(),
                            mixed,
                        }),
                        addressed: c.clone(),
                    },
                    bool_at(&c["observed"], "failedChild"),
                )?;
                return Ok(match projected {
                    Reply::Result { result } => Event::Rewrite { params: result },
                    _ => Event::Drop,
                });
            }
            _ => false,
        };
        Ok(if attributed && recovery_pause {
            Event::Rewrite {
                params: proof.projected_recovery(p, f.method == "Fetch.authRequired"),
            }
        } else if attributed {
            delivery()
        } else {
            withhold()
        })
    }
}
