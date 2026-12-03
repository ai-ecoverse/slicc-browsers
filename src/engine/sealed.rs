use super::dispatch::{bool_at, same, text};
use serde_json::{json, Map, Value};

pub(super) fn retained_request(method: &str, params: &Value, facts: &Value) -> bool {
    let receipt = &facts["request"];
    (method.starts_with("Network.") || method == "Audits.getEncodedResponse")
        && bool_at(receipt, "sealed")
        && ["requestId", "interceptionId"]
            .iter()
            .any(|key| same(receipt, params, key))
}

pub(super) fn preload(method: &str, params: &Value, sources: &[String]) -> bool {
    method == "Page.addScriptToEvaluateOnNewDocument"
        && params.as_object().is_some_and(|p| p.len() == 2)
        && text(params, "worldName").is_some()
        && params["source"]
            .as_str()
            .is_some_and(|s| sources.iter().any(|v| v == s))
}

pub(super) fn ack(method: &str) -> bool {
    method.ends_with(".enable")
        || method.starts_with("Emulation.set")
        || matches!(
            method,
            "Network.emulateNetworkConditions"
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

pub(super) fn recovery_notice(p: &Value) -> Value {
    let mut notice = network(p, 0);
    notice["resourceType"] = json!("Document");
    notice["request"]["headers"] = json!({});
    notice
}

pub(super) fn payload(method: &str, params: &Value) -> Option<Value> {
    if method.starts_with("Network.") {
        return Some(network(params, 0));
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
