use super::dispatch::{bool_at, keys, same, text};
use super::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

pub(super) const ERROR_ORIGIN: &str = "://";

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FailedNavigation {
    pub target_id: String,
    pub frame_id: String,
    pub loader_id: String,
    pub failed_url: String,
}

impl Engine {
    pub(super) fn failed_origin(&self, failed: &str) -> Option<String> {
        let Some((url, written)) = self.classified_text(failed) else {
            return Some(String::new());
        };
        if written.is_some() {
            return Some(self.url_class(failed).origin.unwrap_or_default());
        }
        if url.scheme() == "file" && url.host().is_none() {
            return Some("file://".into());
        }
        let rules = self.rules();
        if !matches!(url.origin(), url::Origin::Tuple(..))
            && ![
                &rules.protected_schemes,
                &rules.any_schemes,
                &rules.extension_frames.schemes,
            ]
            .iter()
            .any(|schemes| super::has(schemes, url.scheme()))
        {
            return None;
        }
        super::origin(&url)
    }

    pub(super) fn error_root_matches(
        &self,
        frame: &Value,
        id: &str,
        loader: &str,
        failed: &str,
    ) -> bool {
        frame.get("parentId").is_none()
            && text(frame, "id") == Some(id)
            && text(frame, "loaderId") == Some(loader)
            && text(frame, "url") == Some(self.rules().error_page.url.as_str())
            && text(frame, "securityOrigin") == Some(ERROR_ORIGIN)
            && !super::exempt(failed)
            && frame["unreachableUrl"]
                .as_str()
                .is_some_and(|u| u == failed || self.failed_origin(failed).as_deref() == Some(u))
    }

    pub fn verify_error_root(
        &self,
        target_id: &str,
        frame: &Value,
        expected: &FailedNavigation,
    ) -> bool {
        !target_id.is_empty()
            && target_id == expected.target_id
            && self.error_root_matches(
                frame,
                &expected.frame_id,
                &expected.loader_id,
                &expected.failed_url,
            )
    }
}

pub(super) fn matching_request(method: &str, params: &Value, receipt: &Value) -> bool {
    (method.starts_with("Network.") || method == "Audits.getEncodedResponse")
        && ["requestId", "interceptionId"]
            .iter()
            .any(|key| same(receipt, params, key))
}

impl super::Engine {
    pub(super) fn retained_request(&self, method: &str, params: &Value, facts: &Value) -> bool {
        let r = &facts["request"];
        matching_request(method, params, r)
            && (bool_at(r, "sealed")
                || (text(r, "overrideUrl").is_some()
                    && (bool_at(r, "privateResponse")
                        || text(r, "responseUrl").is_none_or(|url| !self.ordinary_http(url)))))
    }
}

pub(super) fn preload(method: &str, params: &Value, sources: &[String]) -> bool {
    method == "Page.addScriptToEvaluateOnNewDocument"
        && params.as_object().is_some_and(|p| p.len() == 2)
        && text(params, "worldName").is_some()
        && params["source"]
            .as_str()
            .is_some_and(|s| sources.iter().any(|v| v == s))
}

pub(super) fn metadata_filter(method: &str) -> Option<&'static str> {
    match method {
        "Page.getFrameTree" | "Page.getResourceTree" => Some("frameTree"),
        "Target.getTargetInfo" => Some("targetInfo"),
        "Target.getTargets" => Some("targetInfos"),
        _ => None,
    }
}

pub(super) fn rates(v: &Value) -> bool {
    ["latency", "downloadThroughput", "uploadThroughput"]
        .iter()
        .all(|k| v[k].is_number())
        && v.get("connectionType").is_none_or(Value::is_string)
}

fn legacy_conditions(p: &Value) -> bool {
    keys(p, "offline latency downloadThroughput uploadThroughput connectionType? packetLoss? packetQueueLength? packetReordering?")
        && p["offline"].is_boolean() && rates(p)
        && p.get("packetLoss").is_none_or(|v| v.as_f64().is_some_and(|n| (0.0..=100.0).contains(&n)))
        && p.get("packetQueueLength").is_none_or(Value::is_u64)
        && p.get("packetReordering").is_none_or(Value::is_boolean)
}

fn network_rule(r: &Value) -> bool {
    let fields = concat!(
        "urlPattern latency downloadThroughput uploadThroughput ",
        "connectionType? packetLoss? packetQueueLength? packetReordering? offline?"
    );
    keys(r, fields)
        && r["urlPattern"].is_string()
        && rates(r)
        && r.get("offline").is_none_or(Value::is_boolean)
        && r.get("packetLoss").is_none_or(Value::is_number)
        && r.get("packetQueueLength").is_none_or(Value::is_i64)
        && r.get("packetReordering").is_none_or(Value::is_boolean)
}

pub(super) fn network_setting(method: &str, p: &Value) -> bool {
    match method {
        "Network.setCacheDisabled" => keys(p, "cacheDisabled") && p["cacheDisabled"].is_boolean(),
        "Network.emulateNetworkConditions" => legacy_conditions(p),
        "Network.overrideNetworkState" => {
            keys(
                p,
                "offline latency downloadThroughput uploadThroughput connectionType?",
            ) && p["offline"].is_boolean()
                && rates(p)
        }
        "Network.emulateNetworkConditionsByRule" => {
            keys(
                p,
                "matchedNetworkConditions offline? emulateOfflineServiceWorker?",
            ) && ["offline", "emulateOfflineServiceWorker"]
                .iter()
                .all(|k| p.get(k).is_none_or(Value::is_boolean))
                && p["matchedNetworkConditions"]
                    .as_array()
                    .is_some_and(|rules| rules.iter().all(network_rule))
        }
        _ => true,
    }
}

fn quiet(v: &Value, rule: bool) -> bool {
    v.as_object().is_some_and(|o| {
        (!rule || o.get("urlPattern").is_some_and(Value::is_string))
            && o.iter().all(|(k, v)| match k.as_str() {
                "offline" => v.as_bool() == Some(false),
                "latency" => v.as_f64() == Some(0.0),
                "downloadThroughput" | "uploadThroughput" => v.as_f64() == Some(-1.0),
                "urlPattern" => rule,
                _ => false,
            })
    })
}

pub(super) fn turns_on(method: &str, p: &Value) -> bool {
    match method {
        "Network.emulateNetworkConditions" | "Network.overrideNetworkState" => !quiet(p, false),
        "Network.emulateNetworkConditionsByRule" => !p.as_object().is_some_and(|o| {
            o.get("matchedNetworkConditions")
                .and_then(Value::as_array)
                .is_some_and(|rules| rules.iter().all(|r| quiet(r, true)))
                && o.iter().all(|(k, v)| match k.as_str() {
                    "matchedNetworkConditions" => true,
                    "offline" | "emulateOfflineServiceWorker" => v.as_bool() == Some(false),
                    _ => false,
                })
        }),
        _ => false,
    }
}

pub(super) fn rule_ids(p: &Value, result: &Value) -> bool {
    keys(result, "ruleIds")
        && result["ruleIds"]
            .as_array()
            .zip(p["matchedNetworkConditions"].as_array())
            .is_some_and(|(ids, rules)| {
                ids.len() == rules.len()
                    && ids.iter().all(|v| {
                        v.as_str().is_some_and(|id| {
                            id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit())
                        })
                    })
            })
}

pub(super) fn reply_filter(method: &str) -> Option<&'static str> {
    if method == "Network.emulateNetworkConditionsByRule" {
        Some("networkRuleIds")
    } else if ack(method) {
        Some("ack")
    } else {
        None
    }
}

fn ack(method: &str) -> bool {
    method.ends_with(".enable")
        || method.starts_with("Emulation.set")
        || matches!(
            method,
            "Network.emulateNetworkConditions"
                | "Network.setCacheDisabled"
                | "Fetch.failRequest"
                | "Fetch.continueWithAuth"
                | "Network.overrideNetworkState"
                | "Fetch.disable"
                | "Fetch.continueRequest"
                | "Fetch.fulfillRequest"
                | "Page.setLifecycleEventsEnabled"
                | "Target.setDiscoverTargets"
                | "Target.setAutoAttach"
                | "Runtime.runIfWaitingForDebugger"
        )
}

fn origin(value: &Value) -> Value {
    let origin = value
        .as_str()
        .and_then(|v| url::Url::parse(v).ok())
        .map(|u| u.origin().ascii_serialization())
        .filter(|v| v != "null")
        .unwrap_or_default();
    Value::String(origin)
}

fn network(value: &Value, depth: u8) -> Value {
    let mut out = Map::new();
    if let Some(fields) = value.as_object() {
        for (key, v) in fields {
            let projected = match key.as_str() {
                "headers" => json!({}),
                "type"
                    if matches!(
                        v.as_str(),
                        Some(
                            "Document"
                                | "Stylesheet"
                                | "Image"
                                | "Media"
                                | "Font"
                                | "Script"
                                | "TextTrack"
                                | "XHR"
                                | "Fetch"
                                | "Prefetch"
                                | "EventSource"
                                | "WebSocket"
                                | "Manifest"
                                | "SignedExchange"
                                | "Ping"
                                | "CSPViolationReport"
                                | "Other"
                        )
                    ) =>
                {
                    v.clone()
                }
                "url" | "documentURL" | "requestURL" | "responseURL" if v.is_string() => origin(v),
                "requestId" | "interceptionId" | "frameId" | "loaderId" if v.is_string() => {
                    v.clone()
                }
                "timestamp" | "wallTime" | "status" | "statusCode" | "encodedDataLength"
                | "dataLength" | "opcode"
                    if v.is_number() =>
                {
                    v.clone()
                }
                "canceled" | "mask" | "hasExtraInfo" | "redirectHasExtraInfo" if v.is_boolean() => {
                    v.clone()
                }
                "method"
                    if matches!(
                        v.as_str(),
                        Some(
                            "GET"
                                | "POST"
                                | "PUT"
                                | "PATCH"
                                | "DELETE"
                                | "HEAD"
                                | "OPTIONS"
                                | "CONNECT"
                                | "TRACE"
                        )
                    ) =>
                {
                    v.clone()
                }
                "request" | "response" | "redirectResponse" if depth == 0 && v.is_object() => {
                    network(v, 1)
                }
                _ => continue,
            };
            out.insert(key.clone(), projected);
        }
    }
    Value::Object(out)
}

pub(super) fn recovery_notice(p: &Value, headers: Value, auth: bool) -> Value {
    let request = &p["request"];
    let mut notice = json!({"requestId":p["requestId"],"frameId":p["frameId"],"resourceType":"Document","request":{"method":request["method"],"url":request["url"],"headers":headers}});
    if let Some(id) = text(p, "networkId") {
        notice["networkId"] = json!(id);
    }
    if auth {
        let c = &p["authChallenge"];
        notice["authChallenge"] =
            json!({"origin":c["origin"],"scheme":c["scheme"],"realm":c["realm"]});
        if let Some(source) = c["source"].as_str() {
            notice["authChallenge"]["source"] = json!(source);
        }
    }
    notice
}

pub(super) fn legacy_projector(f: &super::DispatchFacts, sealed_root: bool) -> bool {
    let empty = |v: &Value| v.is_null() || super::dispatch::keys(v, "");
    if !empty(&f.addressed)
        || f.page.revision.is_some()
        || f.page.protected_generation.is_some()
        || f.page.viewport.is_some()
        || !f.page.evidence.is_empty()
    {
        return false;
    }
    let request = &f.context["request"];
    let receipt = super::dispatch::keys(request, "sealed requestId? interceptionId?")
        && bool_at(request, "sealed");
    let only_request = super::dispatch::keys(&f.context, "request");
    match &f.page.frames[..] {
        [m] => {
            let p = &m.frame;
            let cli = empty(&f.context)
                && p.id == "root"
                && p.url == "about:blank"
                && p.security_origin.is_none();
            let cdp = sealed_root
                && !p.id.is_empty()
                && only_request
                && (super::dispatch::keys(request, "") || receipt);
            (cli || cdp)
                && m.origin_read == super::OriginRead::Failed
                && !m.initial_document
                && m.document_box.is_none()
                && p.parent_id.is_none()
                && p.loader_id.is_none()
                && p.default_context.is_none()
                && p.unreachable_url.is_none()
                && p.kind.is_none()
                && p.shown.is_none()
                && p.bounds.is_none()
        }
        [] => only_request && (super::dispatch::keys(request, "") || receipt),
        _ => false,
    }
}

pub(super) fn frame_notice(method: &str) -> bool {
    matches!(
        method,
        "Page.lifecycleEvent"
            | "Page.frameStartedLoading"
            | "Page.frameStoppedLoading"
            | "Page.navigatedWithinDocument"
            | "Page.frameRequestedNavigation"
            | "Page.frameStartedNavigating"
    )
}

pub(super) fn loading_notice(method: &str) -> bool {
    matches!(
        method,
        "Page.lifecycleEvent" | "Page.frameStartedLoading" | "Page.frameStoppedLoading"
    )
}

pub(super) fn notice(method: &str, raw: &Value, origin: &str, child: bool) -> Option<Value> {
    let mut p = json!({"frameId":text(raw, "frameId")?});
    if child {
        if !loading_notice(method) {
            return None;
        }
        if raw["timestamp"].is_number() {
            p["timestamp"] = raw["timestamp"].clone();
        }
        return Some(p);
    }
    if let Some(loader) = text(raw, "loaderId") {
        p["loaderId"] = json!(loader);
    }
    if loading_notice(method) {
        if let Some(name) = text(raw, "name") {
            p["name"] = json!(name);
        }
        if raw["timestamp"].is_number() {
            p["timestamp"] = raw["timestamp"].clone();
        }
    } else {
        p["url"] = json!(origin);
        for key in ["reason", "disposition", "navigationType"] {
            if let Some(value) = text(raw, key) {
                p[key] = json!(value);
            }
        }
    }
    Some(p)
}

pub fn project_sealed_payload(method: &str, params: &Value) -> Option<Value> {
    params.as_object()?;
    if method.starts_with("Network.") {
        let mut projected = network(params, 0);
        let response = match method {
            "Network.responseReceived" => "response",
            "Network.requestWillBeSent" => "redirectResponse",
            _ => "",
        };
        if let Some(fields) = projected.get_mut(response).and_then(Value::as_object_mut) {
            fields.insert("statusText".into(), json!(""));
            fields.insert("headers".into(), json!({}));
        }
        if method == "Network.loadingFailed" {
            let code = params["errorText"].as_str().filter(|s| {
                matches!(
                    *s,
                    "net::ERR_FAILED"
                        | "net::ERR_ABORTED"
                        | "net::ERR_INTERNET_DISCONNECTED"
                        | "net::ERR_BLOCKED_BY_CLIENT"
                )
            });
            projected["errorText"] = json!(code.unwrap_or_default());
        }
        return Some(projected);
    }
    let mut p = match method {
        "Page.javascriptDialogOpening" => {
            json!({"url":origin(&params["url"]),"message":"","defaultPrompt":""})
        }
        "Page.javascriptDialogClosed" => json!({"userInput":""}),
        _ => return None,
    };
    if let Some(id) = text(params, "frameId") {
        p["frameId"] = json!(id);
    }
    if method == "Page.javascriptDialogOpening" {
        if let Some(t @ ("prompt" | "alert" | "confirm" | "beforeunload")) = params["type"].as_str()
        {
            p["type"] = json!(t);
        }
        if let Some(v) = params["hasBrowserHandler"].as_bool() {
            p["hasBrowserHandler"] = json!(v);
        }
    } else if let Some(v) = params["result"].as_bool() {
        p["result"] = json!(v);
    }
    Some(p)
}
