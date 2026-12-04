use super::dispatch::{bool_at, keys, rule, same, text, DispatchFacts, Proof, EVENTS};
use super::{Engine, MeasuredReply, Observation, ReadFrameFacts, Reply, TargetFacts};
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

impl Engine {
    fn event_urls(&self, params: &Value) -> bool {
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
        let mut page = self.partition(
            &f.page,
            bool_at(&f.context, "documentLocked")
                || bool_at(&f.context["observed"], "documentLocked"),
        )?;
        let c = &f.context;
        page.unplaced_child = bool_at(c, "unplacedChild");
        let cleaned = super::client_tools::trim_private_stack(&f.method, &f.params, c);
        let p = cleaned.as_ref().unwrap_or(&f.params);
        let pause = matches!(
            f.method.as_str(),
            "Fetch.requestPaused" | "Fetch.authRequired"
        );
        if let Some((scoped, context)) = page.ordinary_sibling_page(&f.page, c, &f.method) {
            if page.names_failed(p, 0) {
                return Ok(Event::Drop);
            }
            return self.event(&DispatchFacts {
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
            return self.event(&DispatchFacts {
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
        if f.method.is_empty() || !p.is_object() {
            return Err("invalid event facts".into());
        }
        let proof = Proof {
            engine: self,
            page: &page,
            facts: c,
            revision: &f.page.revision,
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
            || (page.root_sealed()
                && ((pause && !recovery_pause) || self.sealed_content_event(&f.method)))
            || c.get("visibility").is_some_and(|s| s != "public")
            || (routed_child && c["child"].get("visibility").is_some_and(|s| s != "public"))
        {
            return Ok(withhold());
        }
        if self.extension_refusal(&page, &f.method).is_some() {
            return Ok(withhold());
        }
        if self.protected_storage_carrier(&f.method, p) {
            return Ok(Event::Drop);
        }
        let mixed = page.mixed();
        if page.stale_positive(c["observed"]["protectedGeneration"].as_u64()) {
            return Ok(withhold());
        }
        if bool_at(c, "queued") && c.get("observed").is_none() {
            return Ok(withhold());
        }
        if let Some(at) = c.get("observed") {
            if at["mixed"].as_bool() != Some(mixed)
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
        let container = match f.method.split_once('.') {
            Some(("Page", _)) => Some("frame"),
            Some(("Target", _)) => Some("targetInfo"),
            _ => None,
        };
        let delivery = || {
            if page.root_sealed() || self.retained_request(&f.method, p, c) {
                if let Some(params) = super::sealed::payload(&f.method, p) {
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
        if f.method == "Runtime.bindingCalled"
            && bool_at(c, "startupBinding")
            && !proof.binding_event(p)
        {
            return Ok(Event::Drop);
        }
        if matches!(
            f.method.as_str(),
            "Debugger.scriptParsed" | "CSS.styleSheetAdded"
        ) {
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
                && self.plain_child(&proof, p, f.method == "Target.attachedToTarget") != Some(true)
            {
                return Ok(Event::Drop);
            }
            return Ok(delivery());
        }
        if !proof.current() || c["observed"]["mixed"].as_bool() != Some(mixed) {
            return Ok(withhold());
        }
        let Some((class, arg)) = rule(EVENTS, &f.method) else {
            return Ok(Event::Drop);
        };
        let r = &c["realm"];
        let req = &c["request"];
        let child = &c["child"];
        let shown = |id: &Value| {
            proof.realm()
                && same(&c["observed"], r, "uniqueId")
                && bool_at(r, "published")
                && r["id"] == *id
        };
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
            "created" => {
                let realm = &p["context"];
                proof.realm()
                    && same(observed, r, "uniqueId")
                    && observed_owner(r)
                    && same(realm, r, "uniqueId")
                    && realm["id"] == r["id"]
                    && realm["origin"] == r["origin"]
                    && realm["auxData"]["isDefault"] == r["isDefault"]
                    && same(&realm["auxData"], r, "frameId")
            }
            "destroyed" => {
                shown(&p["executionContextId"])
                    && text(p, "executionContextUniqueId") == text(r, "uniqueId")
            }
            "realm" => shown(&p[arg]),
            "exception" => shown(&p["exceptionDetails"]["executionContextId"]),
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
                    MeasuredReply {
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
