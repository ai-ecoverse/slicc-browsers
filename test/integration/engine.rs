mod source_receipts;

use serde_json::json;
use slicc_browsers::engine::{Engine, FrameFacts, Har, Role, TargetFacts, ABI};
use slicc_browsers::{protected, CATALOG};

#[allow(deprecated)]
fn decisions(e: &Engine, vectors: protected::Vectors) {
    for row in vectors.urls {
        assert_eq!(e.url(&row.url), row.protected, "{row:?}");
        if let Some(expected) = row.read_only {
            assert_eq!(e.url_read_only(&row.url), expected, "{row:?}");
        }
        assert_eq!(e.har(&row.url) == Har::Exclude, row.protected, "{row:?}");
    }
    for row in vectors.targets.into_iter().chain(vectors.frames) {
        let facts: slicc_browsers::engine::ReadFrameFacts =
            serde_json::from_value(json!(row)).unwrap();
        let frame = e.frame_document_class(&facts);
        assert_eq!(frame.protected, e.frame(&facts), "{row:?}");
        assert_eq!(frame.protected, row.protected, "{row:?}");
        assert_eq!(frame.sealed, row.sealed.unwrap_or(false), "{row:?}");
        assert_eq!(e.sealed(&facts), frame.sealed, "{row:?}");
        let target = e.target_document_class(&facts.frame.target);
        assert_eq!(target.protected, e.target(&facts.frame.target), "{row:?}");
        if facts.frame.security_origin.is_none()
            && facts.origin_read == slicc_browsers::engine::OriginRead::None
        {
            assert_eq!(frame, target, "{row:?}");
        }
        if let Some(origin) = &row.origin {
            assert_eq!(frame.origin.as_ref(), Some(origin), "{row:?}");
        }
        if let Some(role) = &row.role {
            assert_eq!(json!(frame.role), json!(role), "{row:?}");
        }
    }
    for row in vectors.foreign_worlds {
        assert_eq!(e.foreign_world(&row.origin), row.foreign, "{row:?}");
        assert_eq!(
            e.extension_frame(&row.origin),
            row.extension_frame,
            "{row:?}"
        );
    }
    for row in vectors.zone_hosts {
        assert_eq!(e.zone_host(&row.host), row.protected, "{row:?}");
    }
    assert!(!vectors.credential_hosts.is_empty());
    for row in vectors.credential_hosts {
        assert_eq!(e.credential_host(&row.url), row.credential, "{row:?}");
        if row.credential {
            assert_eq!(e.url_class(&row.url).role, Role::Slicc, "{row:?}");
        }
    }
    for row in vectors.inheriting_urls {
        assert_eq!(e.inheriting(&row.url), row.inheriting, "{row:?}");
    }
    for row in vectors.cookie_domains {
        assert_eq!(e.cookie_domain(&row.domain), row.protected, "{row:?}");
    }
    for row in vectors.storage_keys {
        if let Some(role) = &row.role {
            assert_eq!(
                json!(e.storage_key_class(&row.key).role),
                json!(role),
                "{row:?}"
            );
        }
        assert_eq!(e.storage_key(&row.key).protected, row.protected, "{row:?}");
    }
    for row in vectors.kept {
        assert_eq!(e.kept(&row.url), row.kept, "{row:?}");
    }
    for row in vectors.kept_targets {
        let facts: TargetFacts = serde_json::from_value(json!(row)).unwrap();
        assert_eq!(e.kept_target(&facts), row.kept, "{row:?}");
    }
}

#[test]
fn released_page_and_reply_literals_remain_source_compatible() {
    use slicc_browsers::engine::{MeasuredPage, MeasuredReply, PageFacts, PageFrame, ReplyFacts};
    let frame = PageFrame {
        id: "top".into(),
        parent_id: None,
        loader_id: None,
        url: "about:blank".into(),
        security_origin: None,
        default_context: None,
        unreachable_url: None,
        kind: None,
        shown: None,
        bounds: None,
    };
    let page = PageFacts {
        frames: vec![frame],
        revision: None,
    };
    let reply = ReplyFacts {
        method: "Example.method".into(),
        params: json!({}),
        result: json!({"ordinary":true}),
        page: page.clone(),
        observed: None,
    };
    let e = Engine::embedded().unwrap();
    assert!(!e.page(&page).unwrap().mixed);
    assert_eq!(
        json!(e.reply(reply).unwrap())["result"],
        json!({"ordinary":true})
    );
    let _ = ReplyFacts::new(
        "Example.method",
        json!({}),
        PageFacts::new(vec![PageFrame::new("root", "about:blank")]),
    );
    let _: MeasuredReply = ReplyFacts {
        result: json!({}),
        ..Default::default()
    }
    .into();
    let _: MeasuredPage = PageFacts {
        revision: None,
        ..Default::default()
    }
    .into();
}

#[test]
fn startup_wrapper_matches_the_utf8_digest() {
    let v: serde_json::Value = serde_json::from_str(slicc_browsers::ENGINE_VECTORS).unwrap();
    let v = &v["startup"];
    let mut options: slicc_browsers::StartupOptions =
        serde_json::from_value(v["options"].clone()).unwrap();
    for row in std::iter::once(v).chain(v["catalogs"].as_array().unwrap()) {
        if let Some(catalog) = row["catalog"].as_str() {
            options.catalog = catalog.to_owned();
        }
        let text = slicc_browsers::startup_script(v["source"].as_str().unwrap(), &options).unwrap();
        let hash = text.bytes().fold(0xcbf29ce484222325_u64, |h, b| {
            (h ^ u64::from(b)).wrapping_mul(0x100000001b3)
        });
        assert_eq!(format!("{hash:016x}"), row["fnv1a64"].as_str().unwrap());
    }
    assert!(slicc_browsers::startup_script("", &Default::default()).is_err());
}

#[test]
fn custom_command_scope_only_tightens_the_embedded_policy() {
    use slicc_browsers::engine::DispatchFacts;
    let mut c: serde_json::Value = serde_json::from_str(slicc_browsers::CATALOG).unwrap();
    for scope in [
        None,
        Some(json!({"neverForward":["Page.extraMethod"],"knownDomains":["Page","NotCDP"]})),
    ] {
        c.as_object_mut().unwrap().remove("commandScope");
        if let Some(s) = scope.as_ref() {
            c["commandScope"] = s.clone();
        }
        let e = Engine::from_catalog(&c.to_string()).unwrap();
        for (m, want) in [
            ("Tracing.end", false),
            ("Target.exposeDevToolsProtocol", false),
            ("NotCDP.extraMethod", false),
            ("Page.enable", true),
            ("Page.extraMethod", scope.is_none()),
            ("Profiler.enable", scope.is_none()),
        ] {
            let f: DispatchFacts =
                serde_json::from_value(json!({"method":m,"params":{},"page":{"frames":[]}}))
                    .unwrap();
            assert_eq!(
                json!(e.command(&f).unwrap())["action"] == "allow",
                want,
                "{m}"
            );
        }
    }
}

#[test]
fn mixed_page_vectors_run_through_native_decisions() {
    let e = Engine::embedded().unwrap();
    let v: serde_json::Value = serde_json::from_str(slicc_browsers::ENGINE_VECTORS).unwrap();
    let matrix = &v["commandMatrix"];
    for route in matrix["routes"].as_array().unwrap() {
        for method in matrix["methods"].as_array().unwrap() {
            let facts = json!({"method":method,"params":{},"page":v["pages"][route["page"].as_str().unwrap()],"addressed":v["proofs"][route["addressed"].as_str().unwrap()]});
            assert_eq!(
                json!(e.command(&serde_json::from_value(facts).unwrap()).unwrap()),
                matrix["expect"],
                "{method} {route}"
            );
        }
    }
    for group in v["errorRoots"].as_array().unwrap() {
        let expected = serde_json::from_value(group["expected"].clone()).unwrap();
        for row in group["rows"].as_array().unwrap() {
            assert_eq!(
                e.verify_error_root(row["targetId"].as_str().unwrap(), &row["frame"], &expected),
                row["verified"].as_bool().unwrap(),
                "{}",
                row["id"]
            );
        }
    }
    for row in v["invalidPages"].as_array().unwrap() {
        let page = serde_json::from_value(row["page"].clone()).unwrap();
        let msg = row["error"].as_str().unwrap();
        assert_eq!(e.measured_page(&page).unwrap_err(), msg, "{}", row["id"]);
        let f = json!({"page":page,"method":"Page.getFrameTree","result":{}});
        assert_eq!(
            e.project_reply(serde_json::from_value(f).unwrap())
                .unwrap_err(),
            msg,
            "{}",
            row["id"]
        );
    }
    for row in v["rows"].as_array().unwrap() {
        let page = row["page"].as_str().map(|name| v["pages"][name].clone());
        let got = match row["op"].as_str().unwrap() {
            "har" => json!(e.har_for_frame(
                row["url"].as_str().unwrap(),
                row["ownerProtected"].as_bool()
            )),
            "capture" => {
                json!(e.capture_read(&serde_json::from_value(row["frame"].clone()).unwrap()))
            }
            "page" => json!(e
                .measured_page(&serde_json::from_value(page.unwrap()).unwrap())
                .unwrap()),
            op @ ("reply" | "event" | "command") => {
                let mut facts = row.clone();
                facts["page"] = page.unwrap();
                for k in ["addressed", "context"] {
                    if let Some(name) = row[k].as_str() {
                        facts[k] = v["proofs"][name].clone();
                    }
                }
                match op {
                    "reply" => json!(e
                        .project_reply(serde_json::from_value(facts).unwrap())
                        .unwrap()),
                    "command" => json!(e.command(&serde_json::from_value(facts).unwrap()).unwrap()),
                    _ => json!(e.event(&serde_json::from_value(facts).unwrap()).unwrap()),
                }
            }
            op => panic!("unknown op {op}"),
        };
        let mut want = row["expect"].clone();
        for path in ["/result/rects", "/params/rects"] {
            if let Some(rects) = want.pointer_mut(path) {
                let typed: Vec<slicc_browsers::engine::Rect> =
                    serde_json::from_value(rects.take()).unwrap();
                *rects = json!(typed);
            }
        }
        assert_eq!(got, want, "{}", row["id"]);
    }
}

#[test]
fn settlement_rechecks_the_route_and_the_outstanding_incarnation() {
    let e = Engine::embedded().unwrap();
    let v: serde_json::Value = serde_json::from_str(slicc_browsers::ENGINE_VECTORS).unwrap();
    let decision = |f: serde_json::Value, sent| {
        if sent {
            json!(e.project_reply(serde_json::from_value(f).unwrap()).unwrap())
        } else {
            json!(e.command(&serde_json::from_value(f).unwrap()).unwrap())
        }
    };
    for sent in [false, true] {
        let proof = if sent {
            "settlement-pending-sent"
        } else {
            "settlement-pending"
        };
        let mut f = json!({"page":v["pages"]["plain"],"addressed":v["proofs"][proof],"method":"Fetch.continueRequest","params":{"requestId":"pause"},"result":{},"observed":{"revision":"r1","mixed":false}});
        f["addressed"]["request"]["published"] = json!(true);
        for (field, value) in [
            ("/connectionId", json!("renewed")),
            ("/targetId", json!("other")),
            ("/sessionId", json!("foreign")),
            ("/visibility", json!("tombstone")),
            ("/revision", json!("stale")),
            ("/level", json!("browser")),
            ("/signInHold", json!(true)),
            ("/eventRoute/published", json!(false)),
            ("/eventRoute/generation", json!("renewed")),
            ("/eventRoute/frameId", json!("unbound")),
            ("/eventRoute/kind", json!("browserRoot")),
            ("/boundFrames", json!([])),
            ("/frame/loaderId", json!("stale")),
            ("/deliveredRequest/rootLoaderId", json!("other")),
            ("/deliveredRequest/rootFrameId", json!("other")),
            ("/requestGeneration", json!("next")),
            ("/request/state", json!("consumed")),
            ("/deliveredRequest/published", json!(false)),
            ("/deliveredRequest/stage", json!("response")),
            ("/deliveredRequest/url", json!("https://vault.sliccy.ai/")),
            ("/fetchSettlement", json!(false)),
        ] {
            let mut changed = f.clone();
            *changed["addressed"].pointer_mut(field).unwrap() = value;
            assert_eq!(decision(changed, sent)["action"], "refuse", "{field}");
        }
        for (field, value) in [
            ("/eventRoute/sessionId", json!("other")),
            ("/eventRoute/targetId", json!("other")),
            ("/eventRoute/revision", json!("stale")),
            ("/request/published", json!(false)),
        ] {
            let mut changed = f.clone();
            *changed["addressed"].pointer_mut(field).unwrap() = value;
            assert_eq!(decision(changed, sent)["action"], "refuse", "{field}");
        }
        for (key, value) in [
            ("stage", json!("response")),
            ("stage", json!("auth")),
            ("url", json!("https://vault.sliccy.ai/")),
            ("url", json!("data:,fixture")),
            ("url", json!("https://u:p@example.test/")),
            ("url", json!("relative")),
            ("connectionId", json!("other")),
            ("sessionId", json!("other")),
            ("targetId", json!("other")),
            ("routeGeneration", json!("other")),
            ("requestId", json!("other")),
            ("frameId", json!("")),
            ("loaderId", json!("")),
        ] {
            let mut changed = f.clone();
            for slot in ["request", "deliveredRequest"] {
                changed["addressed"][slot][key] = value.clone();
            }
            assert_eq!(
                decision(changed, sent)["action"],
                "refuse",
                "matched {key}: {value}"
            );
        }
        let mut old_revision = f.clone();
        for key in ["frame", "eventRoute"] {
            old_revision["addressed"][key]["revision"] = json!("other");
        }
        old_revision["addressed"]["revision"] = json!("other");
        assert_eq!(decision(old_revision, sent)["action"], "refuse");
        let mut private = f.clone();
        private["addressed"]["guardPrivate"] = json!(true);
        assert_eq!(decision(private, sent)["action"], "refuse");
        for slot in ["request", "deliveredRequest"] {
            for (key, value) in [
                ("privateResponse", json!(true)),
                ("sealed", json!(true)),
                ("visibility", json!("private")),
            ] {
                let mut changed = f.clone();
                changed["addressed"][slot][key] = value;
                assert_eq!(decision(changed, sent)["action"], "refuse", "{slot}.{key}");
            }
        }
        if sent {
            let mut unobserved = f.clone();
            assert_eq!(decision(unobserved.clone(), true), json!({"result":{}}));
            unobserved.as_object_mut().unwrap().remove("observed");
            assert_eq!(decision(unobserved.clone(), true)["action"], "refuse");
            unobserved["observed"] = json!({"revision":"","mixed":false});
            assert_eq!(decision(unobserved, true)["action"], "refuse");
        }
        let mut wrong_phase = f.clone();
        wrong_phase["addressed"]["request"]["state"] = json!(if sent { "pending" } else { "sent" });
        assert_eq!(decision(wrong_phase, sent)["action"], "refuse");
        if !sent {
            let mut reserved = f.clone();
            reserved["addressed"]["request"]["command"] =
                json!({"method":f["method"],"params":f["params"]});
            assert_eq!(decision(reserved, false)["action"], "refuse");
        }
        for absent in [
            "requestGeneration",
            "eventRoute",
            "frame",
            "request",
            "deliveredRequest",
            "fetchSettlement",
        ] {
            let mut changed = f.clone();
            changed["addressed"].as_object_mut().unwrap().remove(absent);
            assert_eq!(decision(changed, sent)["action"], "refuse", "{absent}");
        }
        for k in [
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
        ] {
            let mut changed = f.clone();
            changed["addressed"]["request"][k] = json!("other");
            assert_eq!(decision(changed, sent)["action"], "refuse", "{k}");
        }
        for (url, locked) in [("about:srcdoc", false), ("https://example.test", true)] {
            let mut changed = f.clone();
            changed["page"]["frames"][0]["url"] = json!(url);
            if locked {
                changed["addressed"]["documentLocked"] = json!(true);
            } else {
                changed["page"]["frames"][0]["originRead"] = json!("failed");
            }
            assert_eq!(decision(changed, sent)["action"], "refuse");
        }
        let mut network = f.clone();
        for key in ["request", "deliveredRequest"] {
            network["addressed"][key]["kind"] = json!("network");
        }
        assert_eq!(decision(network, sent)["action"], "refuse");
        let mut changed = f.clone();
        changed["page"]["frames"][0]["loaderId"] = json!("replacement");
        changed["addressed"]["frame"]["loaderId"] = json!("replacement");
        assert_eq!(decision(changed, sent), decision(f.clone(), sent));
        let mut unsupported = f.clone();
        unsupported["method"] = json!("Fetch.getResponseBody");
        assert_eq!(decision(unsupported, sent)["action"], "refuse");
        if sent {
            for (key, value) in [
                ("method", json!("Fetch.failRequest")),
                ("params", json!({"requestId":"different"})),
            ] {
                let mut changed = f.clone();
                changed["addressed"]["request"]["command"][key] = value;
                assert_eq!(decision(changed, true)["action"], "refuse");
            }
        }
        let mut missing = f;
        missing["addressed"]["deliveredRequest"]
            .as_object_mut()
            .unwrap()
            .remove("rootLoaderId");
        assert_eq!(decision(missing, sent)["action"], "refuse");
    }
}

#[test]
fn a_delivered_pause_rechecks_placement_journal_and_override_boundaries() {
    let e = Engine::embedded().unwrap();
    let v: serde_json::Value = serde_json::from_str(slicc_browsers::ENGINE_VECTORS).unwrap();
    for sent in [false, true] {
        let proof = if sent {
            "settlement-child-sent"
        } else {
            "settlement-child"
        };
        let f = json!({"page":v["pages"]["settledChild"],"addressed":v["proofs"][proof],"method":"Fetch.fulfillRequest","params":{"requestId":"pause","responseCode":204},"result":{}});
        let allows = |mut f: serde_json::Value| {
            if !sent {
                return json!(e.command(&serde_json::from_value(f).unwrap()).unwrap())["action"]
                    == "allow";
            }
            let page = serde_json::from_value(f["page"].clone()).unwrap();
            f["observed"] = json!({"revision":f["page"]["revision"],"mixed":e.measured_page(&page).unwrap().mixed});
            f["addressed"]["request"]["command"] =
                json!({"method":f["method"],"params":f["params"]});
            json!(e.project_reply(serde_json::from_value(f).unwrap()).unwrap())
                .get("result")
                .is_some()
        };
        assert!(allows(f.clone()));
        let mut failed_root = f.clone();
        failed_root["page"]["frames"][0]["originRead"] = json!("failed");
        let page = serde_json::from_value(failed_root["page"].clone()).unwrap();
        let root = &e.measured_page(&page).unwrap().frames["top"];
        assert!(!root.frame.protected && !root.sealed);
        assert!(!allows(failed_root));
        let mut original = f.clone();
        let child = &mut original["page"]["frames"][1];
        child["loaderId"] = json!("previous-child");
        child["url"] = json!("https://example.test/child");
        for (method, params) in [
            ("Fetch.continueRequest", json!({"requestId":"pause"})),
            (
                "Fetch.fulfillRequest",
                json!({"requestId":"pause","responseCode":204}),
            ),
            (
                "Fetch.failRequest",
                json!({"requestId":"pause","errorReason":"Aborted"}),
            ),
        ] {
            let mut call = original.clone();
            call["method"] = json!(method);
            call["params"] = params;
            assert!(allows(call), "{method}");
        }
        for (key, value) in [
            ("originRead", json!("failed")),
            ("parentId", json!("unknown")),
            ("loaderId", json!("")),
            ("loaderId", json!(null)),
        ] {
            let mut changed = original.clone();
            changed["page"]["frames"][1][key] = value;
            assert!(!allows(changed), "{key}");
        }
        let mut child_error = original.clone();
        let child = &mut child_error["page"]["frames"][1];
        child["url"] = json!("chrome-error://chromewebdata/");
        child["unreachableUrl"] = json!("https://vault.sliccy.ai/");
        assert!(!allows(child_error.clone()));
        child_error["page"]["frames"][1]["loaderId"] = json!("new");
        assert!(allows(child_error));
        if sent {
            let mut error = original.clone();
            error["backendError"] = json!({"code":-1,"message":"fixture"});
            error["result"] = json!(null);
            error["observed"] = json!({"revision":"r2","mixed":false});
            let project = |f| json!(e.project_reply(serde_json::from_value(f).unwrap()).unwrap());
            assert_eq!(
                project(error.clone()),
                json!({"backendError":error["backendError"]})
            );
            error["page"]["frames"][1]["originRead"] = json!("failed");
            assert_eq!(project(error)["action"], "refuse");
        }
        original["addressed"]["boundFrames"] = json!(["top"]);
        assert!(!allows(original));
        let mut removed = v["pages"]["settlement-journal-replacement"].clone();
        removed["frames"].as_array_mut().unwrap().pop();
        let mut changed = f.clone();
        changed["page"] = removed;
        changed["observedGeneration"] = json!(1);
        assert!(allows(changed.clone()));
        if sent {
            for stamp in [json!(0), json!(2), json!(null)] {
                let mut stale = changed.clone();
                stale["observedGeneration"] = stamp;
                assert!(!allows(stale));
            }
        }
        changed["page"]["evidence"][0]["loaderId"] = json!("previous-child");
        assert!(!allows(changed));
        let mut unplaced = f.clone();
        unplaced["page"] = v["pages"]["settlement-journal-replacement"].clone();
        unplaced["page"]["evidence"][0]["frameId"] = json!("other");
        unplaced["observedGeneration"] = json!(1);
        unplaced["page"]["frames"]
            .as_array_mut()
            .unwrap()
            .push(json!({"id":"other","parentId":"top","url":"https://example.test/"}));
        assert!(!allows(unplaced));
        let mut sealed = f.clone();
        sealed["page"] = v["pages"]["settledRoot"].clone();
        for k in ["revision", "frame", "eventRoute"] {
            sealed["addressed"][k] = v["proofs"]["settlement-seal"][k].clone();
        }
        assert!(allows(sealed.clone()));
        let mut non_error = sealed.clone();
        non_error["addressed"]["documentLocked"] = json!(true);
        non_error["page"]["frames"][0]["url"] = json!("https://example.test/non-error");
        let page = serde_json::from_value(non_error["page"].clone()).unwrap();
        assert!(
            e.measured_page(&page).unwrap().frames["top"]
                .frame
                .protected
        );
        assert!(!allows(non_error));
        for (field, value) in [
            ("url", json!("https://example.test")),
            ("unreachableUrl", json!("https://example.test")),
            ("unreachableUrl", json!(null)),
        ] {
            let mut locked = sealed.clone();
            locked["addressed"]["documentLocked"] = json!(true);
            locked["page"]["frames"][0][field] = value;
            if field == "url" {
                locked["page"]["frames"][0]["unreachableUrl"] = json!(null);
            }
            assert!(!allows(locked), "sealed {field}");
        }
        sealed["page"]["frames"][0]["loaderId"] = json!("L1");
        sealed["addressed"]["frame"]["loaderId"] = json!("L1");
        assert!(!allows(sealed));
        let mut cont = f;
        cont["method"] = json!("Fetch.continueRequest");
        cont["params"] = json!({"requestId":"pause","url":"https://example.test/next"});
        for slot in ["request", "deliveredRequest"] {
            cont["addressed"][slot]["networkId"] = json!("network");
        }
        assert!(allows(cont.clone()));
        for (key, value) in [
            ("url", json!("https://vault.sliccy.ai/")),
            ("headers", json!([{"name":"Bad Key","value":"fixture"}])),
            ("interceptResponse", json!(true)),
        ] {
            let mut invalid = cont.clone();
            invalid["params"][key] = value;
            assert!(!allows(invalid), "{key}");
        }
        cont["addressed"]["request"]["networkId"] = json!("other");
        assert!(!allows(cont));
    }
}

#[test]
fn an_ordinary_root_does_not_replace_any_context_event_receipt() {
    let e = Engine::embedded().unwrap();
    let v: serde_json::Value = serde_json::from_str(slicc_browsers::ENGINE_VECTORS).unwrap();
    let controls: Vec<_> = v["rows"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| {
            let id = r["id"].as_str().unwrap();
            id.starts_with("placement.")
                && (id.ends_with(".ordinary") || id.ends_with(".current-commit"))
        })
        .collect();
    assert_eq!(controls.len(), 8);
    for row in controls {
        let mut facts = row.clone();
        facts["page"] = v["pages"]["plain"].clone();
        facts["context"] = v["proofs"][row["context"].as_str().unwrap()].clone();
        let decision = |f| json!(e.event(&serde_json::from_value(f).unwrap()).unwrap());
        assert_eq!(
            decision(facts.clone()),
            json!({"action":"pass"}),
            "{}",
            row["method"]
        );
        for (path, value) in [
            ("/context/boundFrames", json!([])),
            ("/context/realm/frameId", json!("missing")),
            ("/context/realm/sessionId", json!("private")),
            ("/page/frames/0/loaderId", json!("next")),
            ("/page/revision", json!("next")),
        ] {
            let mut changed = facts.clone();
            *changed.pointer_mut(path).unwrap() = value;
            assert_eq!(
                decision(changed),
                json!({"action":"drop"}),
                "{} {path}",
                row["method"]
            );
        }
    }
}

#[test]
fn every_deliverable_event_loses_its_grant_on_a_foreign_route() {
    let e = Engine::embedded().unwrap();
    let v: serde_json::Value = serde_json::from_str(slicc_browsers::ENGINE_VECTORS).unwrap();
    let invalid = json!({"method":"Example.notice","params":null,"page":v["pages"]["plain"]});
    assert_eq!(
        e.event(&serde_json::from_value(invalid).unwrap())
            .unwrap_err(),
        "invalid event facts"
    );
    for row in v["rows"].as_array().unwrap().iter().filter(|r| {
        r["op"] == "event" && matches!(r["expect"]["action"].as_str(), Some("pass" | "rewrite"))
    }) {
        let mut facts = row.clone();
        facts["page"] = v["pages"][row["page"].as_str().unwrap()].clone();
        facts["context"] = row["context"]
            .as_str()
            .map(|name| v["proofs"][name].clone())
            .unwrap_or_default();
        facts["context"]["eventRoute"]["sessionId"] = json!("another-attachment");
        let got = json!(e.event(&serde_json::from_value(facts).unwrap()).unwrap());
        assert!(
            matches!(got["action"].as_str(), Some("drop" | "internal")),
            "{}",
            row["id"]
        );
    }
}

#[test]
fn cdp_client_can_construct_both_target_fact_literals() {
    let engine = Engine::embedded().unwrap();
    let partial = TargetFacts {
        kind: Some("browser_ui".into()),
        ..TargetFacts::default()
    };
    assert!(engine.target(&partial));
    let facts = TargetFacts {
        url: "about:blank".into(),
        kind: None,
        previous: true,
        navigating: false,
        document_url: None,
        unreachable_url: None,
        opener: Some("protected".into()),
        context_origin: None,
    };
    assert!(!engine.target(&facts));
    assert!(engine.frame(&facts.with_security_origin(Some("file://".into()))));
}

#[test]
fn released_struct_literals_and_origin_read_wrappers_compile() {
    use slicc_browsers::engine::{OriginRead, PageFacts, PageFrame, ReplyFacts, UrlClass};
    let old = UrlClass {
        protected: false,
        role: Role::Ordinary,
        origin: None,
    };
    assert_eq!(old, UrlClass::default());
    assert_eq!(old, UrlClass::new(false, Role::Ordinary, None));
    let frame = FrameFacts {
        target: TargetFacts::new("about:blank"),
        security_origin: None,
    };
    let e = Engine::embedded().unwrap();
    let target_class: UrlClass = e.target_class(&frame.target);
    let frame_class: UrlClass = e.frame_class(&frame);
    assert_eq!(target_class, old);
    assert_eq!(frame_class, old);
    assert!(!e.sealed(&frame));
    assert!(e.sealed(&frame.with_origin_read(OriginRead::Failed)));
    let f = PageFrame {
        id: "top".into(),
        parent_id: None,
        loader_id: None,
        url: "about:blank".into(),
        security_origin: None,
        default_context: None,
        unreachable_url: None,
        kind: None,
        shown: None,
        bounds: None,
    };
    let page = PageFacts {
        frames: vec![f],
        revision: None,
    };
    let _reply = ReplyFacts {
        method: "Page.reload".into(),
        params: json!({}),
        result: json!({}),
        page,
        observed: None,
    };
    let page = PageFacts::new(vec![PageFrame::new("top", "about:blank")]);
    use slicc_browsers::engine::{Capture, DocumentPageDecision, FrameDecision, PageDecision};
    let legacy: PageDecision = e.page(&page).unwrap();
    let released = FrameDecision {
        protected: false,
        role: Role::Ordinary,
        capture: Capture::Allow,
    };
    let FrameDecision {
        protected,
        role,
        capture,
    } = &legacy.frames["top"];
    assert_eq!(
        (*protected, *role, *capture),
        (released.protected, released.role, released.capture)
    );
    let read: DocumentPageDecision = e.page_document(&page).unwrap();
    assert!(!read.frames["top"].sealed);
    assert!(e
        .reply(ReplyFacts::new("Page.reload", json!({}), page))
        .is_ok());
}

#[test]
fn every_protected_vector_runs_through_native_decisions() {
    let rows = protected::vectors();
    let engine = Engine::embedded()
        .unwrap()
        .try_with_extra_origins(&rows.origins)
        .unwrap();
    decisions(&engine, rows);
    for (key, text) in slicc_browsers::catalog().refusals {
        assert_eq!(engine.refusal(&key).unwrap(), text);
    }
    assert!(engine.refusal("missing").is_err());
}

#[test]
fn invalid_extra_origins_reject_the_entire_configuration() {
    let base = Engine::embedded().unwrap();
    let data: protected::VectorsWithConfigErrors =
        serde_json::from_str(slicc_browsers::PROTECTED).unwrap();
    for row in data.config_errors {
        assert_eq!(
            base.try_with_extra_origins(&row.extra_origins).err(),
            Some(row.error)
        );
        assert!(!base.cookie_domain("allowed.example"));
    }
    let origins = [
        "http://kept.test:3456",
        "not a URL",
        "moz-extension://own",
        "data:,opaque",
    ]
    .map(String::from);
    let legacy = base.with_extra_origins(&origins);
    assert!(legacy.cookie_domain("kept.test") && legacy.url("ws://kept.test:3456"));
    assert!(legacy.url("moz-extension://own/path"));
}

#[test]
fn invalid_custom_rules_name_the_field() {
    #[derive(serde::Deserialize)]
    struct Invalid {
        field: String,
        value: serde_json::Value,
        error: String,
    }
    let cases: Vec<Invalid> =
        serde_json::from_str(include_str!("fixtures/invalid-engine-rules.json")).unwrap();
    for case in cases {
        let mut catalog: serde_json::Value = serde_json::from_str(CATALOG).unwrap();
        let mut leaf = &mut catalog["protectedOrigins"];
        for key in case.field.split('.') {
            leaf = &mut leaf[key];
        }
        *leaf = case.value;
        let error = Engine::from_catalog(&catalog.to_string()).err().unwrap();
        assert!(error.contains(&case.error), "{}: {}", case.field, error);
    }
}

#[test]
fn classes_and_custom_catalog_are_not_a_second_policy() {
    let e = Engine::embedded().unwrap();
    assert!(std::ptr::eq(e, Engine::embedded().unwrap()));
    assert_eq!(e.info().abi, ABI);
    let e = e.with_extra_origins(&["https://custom.test:3210".into()]);
    for (url, protected, role, origin) in [
        (
            "https://seven.sliccy.ai/path",
            true,
            Role::Seven,
            Some("https://seven.sliccy.ai"),
        ),
        (
            "https://seven.sliccy.ai./path",
            true,
            Role::Slicc,
            Some("https://seven.sliccy.ai"),
        ),
        (
            "blob:https://seven.sliccy.ai./path",
            true,
            Role::Slicc,
            Some("https://seven.sliccy.ai"),
        ),
        (
            "http://seven.sliccy.ai/",
            true,
            Role::Slicc,
            Some("http://seven.sliccy.ai"),
        ),
        (
            "https://vault-stage.sliccy.ai/",
            true,
            Role::Slicc,
            Some("https://vault-stage.sliccy.ai"),
        ),
        (
            "https://custom.test:3210/a",
            true,
            Role::Extra,
            Some("https://custom.test:3210"),
        ),
        (
            "about:settings",
            true,
            Role::Browser,
            Some("chrome://settings"),
        ),
        (
            "chrome-extension://a/page",
            true,
            Role::Extension,
            Some("chrome-extension://a"),
        ),
        ("file:///x", true, Role::File, None),
        ("broken", true, Role::Unparseable, None),
        ("null", false, Role::Ordinary, None),
        (
            "https://example.test",
            false,
            Role::Ordinary,
            Some("https://example.test"),
        ),
        (
            "https://ims-na1.adobelogin.com",
            false,
            Role::Ordinary,
            Some("https://ims-na1.adobelogin.com"),
        ),
    ] {
        let class = e.url_class(url);
        assert_eq!(
            (class.protected, class.role, class.origin.as_deref()),
            (protected, role, origin),
            "{url}"
        );
    }
    let mut c: serde_json::Value = serde_json::from_str(CATALOG).unwrap();
    c["seven"]["originHostPattern"] = json!(r"^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.example$");
    c["protectedOrigins"]["domains"] = json!(["example"]);
    c["credentialOrigins"] = json!(false);
    c["protectedOrigins"]
        .as_object_mut()
        .unwrap()
        .remove("refusal");
    let parsed: slicc_browsers::ProtectedOrigins =
        serde_json::from_value(c["protectedOrigins"].clone()).unwrap();
    assert_eq!(
        parsed.refusal,
        slicc_browsers::catalog().protected_origins.refusal
    );
    let custom = Engine::from_catalog(&c.to_string()).unwrap();
    assert_eq!(custom.url_class("https://tenant.example").role, Role::Seven);
    assert!(!custom.url_read_only("not parseable"));
    assert!(custom.unparseable("not parseable"));
    assert!(custom.extension_frame("chrome-extension://a/"));
    assert_ne!(custom.info().digest, e.info().digest);
    assert!(Engine::from_catalog("{}").is_err());
    c["seven"]["originHostPattern"] = json!("(");
    assert!(Engine::from_catalog(&c.to_string()).is_err());
}

#[test]
fn a_locked_ordinary_root_projects_its_trees_like_the_unlocked_root() {
    let e = Engine::embedded().unwrap();
    let v: serde_json::Value = serde_json::from_str(slicc_browsers::ENGINE_VECTORS).unwrap();
    let mut rows = 0;
    for row in v["rows"].as_array().into_iter().flatten() {
        let id = row["id"].as_str().unwrap();
        if !id.starts_with("document-lock.tree.ordinary.") {
            continue;
        }
        let mut facts = row.clone();
        facts["page"] = v["pages"][row["page"].as_str().unwrap()].clone();
        facts["addressed"] = v["proofs"][row["addressed"].as_str().unwrap()].clone();
        assert_eq!(facts["addressed"]["documentLocked"], true, "{id}");
        assert!(facts["observed"].is_object(), "{id}");
        facts["addressed"]["documentLocked"] = json!(false);
        assert_eq!(
            json!(e
                .project_reply(serde_json::from_value(facts).unwrap())
                .unwrap()),
            row["expect"],
            "{id}"
        );
        rows += 1;
    }
    assert_eq!(rows, 9);
}

#[test]
fn a_locked_tree_keeps_its_seal_while_any_sign_in_hold_fact_is_not_false() {
    let e = Engine::embedded().unwrap();
    let v: serde_json::Value = serde_json::from_str(slicc_browsers::ENGINE_VECTORS).unwrap();
    let row = |id: &str| {
        v["rows"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|r| r["id"] == id)
            .unwrap()
            .clone()
    };
    let held = row("document-lock.tree.sealed.sign-in-hold.frame");
    let released = row("document-lock.tree.ordinary.frame");
    for (hold, want) in [
        (json!(true), &held["expect"]),
        (json!(null), &held["expect"]),
        (json!("held"), &held["expect"]),
        (json!(1), &held["expect"]),
        (json!({}), &held["expect"]),
        (json!(false), &released["expect"]),
    ] {
        let mut facts = held.clone();
        facts["page"] = v["pages"][held["page"].as_str().unwrap()].clone();
        facts["addressed"] = v["proofs"]["locked-page-root"].clone();
        facts["addressed"]["signInHold"] = hold.clone();
        assert_eq!(
            json!(e
                .project_reply(serde_json::from_value(facts).unwrap())
                .unwrap()),
            *want,
            "held tab {hold}"
        );
    }
}

#[test]
fn a_locked_extension_root_keeps_its_seal_when_the_catalog_does_not_protect_it() {
    let mut catalog: serde_json::Value = serde_json::from_str(CATALOG).unwrap();
    catalog["protectedOrigins"]["protectedSchemes"]
        .as_array_mut()
        .unwrap()
        .retain(|s| s != "chrome-extension");
    let e = Engine::from_catalog(&catalog.to_string()).unwrap();
    let origin = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
    let url = format!("{origin}/page.html");
    assert!(!e.url(&url));
    assert!(e.extension_frame(&url));
    let reply = |locked: bool| {
        let facts = json!({
            "method": "Page.getFrameTree",
            "params": {},
            "page": {"frames": [{"id": "top", "loaderId": "L1", "url": url}], "revision": "r1"},
            "observed": {"revision": "r1", "mixed": false},
            "addressed": {"documentLocked": locked},
            "result": {"frameTree": {"frame": {"id": "top", "loaderId": "L1", "url": url, "securityOrigin": origin}}}
        });
        json!(e
            .project_reply(serde_json::from_value(facts).unwrap())
            .unwrap())
    };
    assert_eq!(
        reply(false),
        json!({"action": "refuse", "reason": "reply.unprojectable"})
    );
    assert_eq!(
        reply(true),
        json!({"result": {"frameTree": {"frame": {"id": "top", "loaderId": "L1", "url": origin, "securityOrigin": ""}}}}),
        "locked extension root"
    );
}

#[test]
fn blob_resources_check_the_tuple_origin_without_catalog_unwrapping() {
    let mut catalog: serde_json::Value = serde_json::from_str(CATALOG).unwrap();
    catalog["protectedOrigins"]["innerSchemes"]
        .as_array_mut()
        .unwrap()
        .retain(|s| s != "blob");
    let e = Engine::from_catalog(&catalog.to_string()).unwrap();
    let v: serde_json::Value = serde_json::from_str(slicc_browsers::ENGINE_VECTORS).unwrap();
    for id in ["blob", "protected-blob"] {
        let proof = &v["proofs"]["realm-resources"];
        let script = &proof["scripts"][id];
        assert!(!e.url(script["embedderName"].as_str().unwrap()));
        let facts = json!({"method":"Debugger.getScriptSource","params":{"scriptId":id},"page":v["pages"]["mixed"],"addressed":proof});
        let decision = e.command(&serde_json::from_value(facts).unwrap()).unwrap();
        assert_eq!(json!(decision)["action"] == "allow", id == "blob", "{id}");
    }
}

#[test]
fn a_credential_host_needs_a_listed_protected_label_no_seven_host_or_extra_origin_claims() {
    let ntfy = "https://ntfy.sliccy.ai/";
    let shipped = Engine::embedded().unwrap();
    assert!(shipped.credential_host(ntfy));
    assert!(shipped.url(ntfy));
    assert!(!shipped.credential_host("https://ntfy.sliccy.ai./"));
    assert!(!shipped.credential_host("https://ntfy%2Esliccy%2Eai/"));
    for extra in ["https://ntfy.sliccy.ai", "http://ntfy.sliccy.ai:8080"] {
        let e = shipped.try_with_extra_origins(&[extra.into()]).unwrap();
        assert!(!e.credential_host(ntfy), "{extra}");
        assert!(e.url(ntfy), "{extra}");
    }
    assert!(shipped
        .try_with_extra_origins(&["https://other.example".into()])
        .unwrap()
        .credential_host(ntfy));
    let custom = |change: &dyn Fn(&mut serde_json::Value)| {
        let mut c: serde_json::Value = serde_json::from_str(CATALOG).unwrap();
        change(&mut c);
        Engine::from_catalog(&c.to_string()).unwrap()
    };
    for (name, e, url, protected) in [
        (
            "the label back in the Seven role",
            custom(&|c| {
                c["seven"]["excludedLabels"]
                    .as_array_mut()
                    .unwrap()
                    .retain(|l| l != "ntfy")
            }),
            ntfy,
            true,
        ),
        (
            "the label also unprotected",
            custom(&|c| {
                c["protectedOrigins"]["zones"][0]["unprotectedLabels"]
                    .as_array_mut()
                    .unwrap()
                    .push(json!("ntfy"))
            }),
            ntfy,
            false,
        ),
        (
            "the host listed in hosts",
            custom(&|c| {
                c["protectedOrigins"]["hosts"]
                    .as_array_mut()
                    .unwrap()
                    .push(json!("ntfy.sliccy.ai"))
            }),
            ntfy,
            true,
        ),
        (
            "the host listed in domains",
            custom(&|c| c["protectedOrigins"]["domains"] = json!(["ntfy.sliccy.ai"])),
            ntfy,
            true,
        ),
        (
            "the labels removed",
            custom(&|c| {
                c["protectedOrigins"]["zones"][0]
                    .as_object_mut()
                    .unwrap()
                    .remove("credentialLabels");
            }),
            ntfy,
            true,
        ),
        (
            "a Seven label listed",
            custom(&|c| c["protectedOrigins"]["zones"][0]["credentialLabels"] = json!(["seven"])),
            "https://seven.sliccy.ai/",
            true,
        ),
        (
            "the vault host listed",
            custom(&|c| c["protectedOrigins"]["zones"][0]["credentialLabels"] = json!(["vault"])),
            "https://vault.sliccy.ai/",
            true,
        ),
    ] {
        assert!(!e.credential_host(url), "{name}");
        assert_eq!(e.url(url), protected, "{name}");
    }
}

#[test]
fn the_zone_protects_sliccy_ai_one_label_deep() {
    let e = Engine::embedded().unwrap();
    for (url, protected, role) in [
        ("https://seven.sliccy.ai/", true, Role::Seven),
        ("wss://seven.sliccy.ai/", true, Role::Slicc),
        ("ws://seven.sliccy.ai/", true, Role::Slicc),
        ("https://main--seven.sliccy.ai/", true, Role::Seven),
        ("https://www.sliccy.ai/7", true, Role::Seven),
        ("https://vault.sliccy.ai/", true, Role::Slicc),
        ("https://vault-feature-x.sliccy.ai/", true, Role::Slicc),
        ("http://main--seven.sliccy.ai:8080/", true, Role::Slicc),
        ("https://a_b.sliccy.ai/", true, Role::Slicc),
        ("https://get.sliccy.ai/", false, Role::Ordinary),
        ("https://lease-pilot.sliccy.ai/", false, Role::Ordinary),
        ("https://ntfy.sliccy.ai/", true, Role::Slicc),
        ("wss://ntfy.sliccy.ai/", true, Role::Slicc),
        ("https://ntfy2.sliccy.ai/", true, Role::Seven),
        ("https://x.ntfy.sliccy.ai/", false, Role::Ordinary),
        ("https://sliccy.ai/", false, Role::Ordinary),
        ("https://a.b.sliccy.ai/", false, Role::Ordinary),
        ("https://main--seven.sliccy.ai../", false, Role::Ordinary),
        ("https://sliccy.ai.example.com/", false, Role::Ordinary),
    ] {
        let class = e.url_class(url);
        assert_eq!((class.protected, class.role), (protected, role), "{url}");
    }
    for (domain, protected) in [
        (".sliccy.ai", true),
        ("sliccy.ai", true),
        ("ai", true),
        ("main--seven.sliccy.ai", true),
        ("get.sliccy.ai", false),
        ("a.b.sliccy.ai", false),
        ("main--seven.sliccy.ai..", false),
    ] {
        assert_eq!(e.cookie_domain(domain), protected, "{domain}");
    }
    for (key, protected) in [
        ("https://widget.example/^0https://sliccy.ai", true),
        ("https://widget.example/^0https://get.sliccy.ai", false),
        ("https://sliccy.ai/", false),
    ] {
        assert_eq!(e.storage_key(key).protected, protected, "{key}");
    }
    let mut c: serde_json::Value = serde_json::from_str(CATALOG).unwrap();
    c["protectedOrigins"]["domains"] = json!(["example.test"]);
    c["protectedOrigins"]["hosts"] = json!(["named.other.test"]);
    c["protectedOrigins"]
        .as_object_mut()
        .unwrap()
        .remove("zones");
    let legacy = Engine::from_catalog(&c.to_string()).unwrap();
    assert!(!legacy.url("https://seven.sliccy.ai/"));
    assert!(legacy.cookie_domain("other.test"));
    assert!(
        !legacy
            .storage_key("https://widget.example/^0https://other.test")
            .protected
    );
}

#[test]
fn network_projection_survives_malformed_header_text() {
    let e = Engine::embedded().unwrap();
    let v: serde_json::Value = serde_json::from_str(slicc_browsers::ENGINE_VECTORS).unwrap();
    let pieces = [
        "<",
        ">",
        "<<",
        ">>",
        "url=",
        "'",
        "\"",
        "\u{fc}",
        "https://vault.sliccy.ai/a?k=K1",
        "https:\\\\vault.sliccy.ai\\a?k=K1",
        "\\",
        "//vault.sliccy.ai/b?k=K1",
        "/r?k=K1",
        ",",
        ";",
        " ",
        "\r\n",
        ":",
        "Link: ",
        "Location: ",
    ];
    let mut texts = vec![String::new()];
    for _ in 0..3 {
        let longer: Vec<String> = texts
            .iter()
            .flat_map(|t| pieces.iter().map(move |p| format!("{t}{p}")))
            .collect();
        texts.extend(longer);
    }
    texts.sort();
    texts.dedup();
    for base in [
        "https://vault.sliccy.ai/next?k=K1",
        "https://example.test/next?v=2",
    ] {
        for text in &texts {
            let response = json!({"url":base,"status":302,"headers":{"Link":text,"Refresh":text,"Location":text,"Content-Location":text,"X-Other":text},"headersText":text,"requestHeadersText":text});
            let facts = json!({"method":"Network.responseReceived","params":{"requestId":"n","frameId":"top","loaderId":"L1","response":response},"page":v["pages"]["plain"]});
            let got = json!(e
                .event(&serde_json::from_value(facts.clone()).unwrap())
                .unwrap());
            let shown = match got["action"].as_str() {
                Some("pass") => facts["params"].clone(),
                Some("rewrite") => got["params"].clone(),
                other => panic!("{other:?} {text:?}"),
            };
            let flat = shown.to_string();
            assert!(
                !flat.contains("vault.sliccy.ai/a") && !flat.contains("vault.sliccy.ai\\\\a"),
                "{base} {text:?} {shown}"
            );
            let target = url::Url::parse(base).unwrap().join(text).ok();
            if target.is_some_and(|u| e.url_read_only(u.as_str())) {
                assert_eq!(
                    shown["response"]["headers"]["Location"], "https://vault.sliccy.ai",
                    "{text:?} {shown}"
                );
            }
        }
    }
}

#[test]
fn a_scheme_relative_reference_follows_its_base_onto_an_http_extra_origin() {
    let e = Engine::embedded()
        .unwrap()
        .try_with_extra_origins(&["http://restricted.invalid".into()])
        .unwrap();
    let v: serde_json::Value = serde_json::from_str(slicc_browsers::ENGINE_VECTORS).unwrap();
    let page = &v["pages"]["plain"];
    let event = |method: &str, params: serde_json::Value, context: &serde_json::Value| {
        let facts = json!({"method":method,"params":params,"page":page,"context":context});
        json!(e.event(&serde_json::from_value(facts).unwrap()).unwrap())
    };
    for (target, want) in [
        (
            "//restricted.invalid/private?k=K1",
            json!("http://restricted.invalid"),
        ),
        ("//example.test/private?v=2", json!(null)),
    ] {
        let params = json!({"requestId":"n","frameId":"top","loaderId":"L1","response":{"url":"http://example.test/hop","status":302,"headers":{"Location":target}}});
        let got = event("Network.responseReceived", params, &json!({}));
        if want.is_null() {
            assert_eq!(got, json!({"action":"pass"}), "{target}");
        } else {
            assert_eq!(
                got["params"]["response"]["headers"]["Location"], want,
                "{got}"
            );
        }
    }
    let mut context = v["proofs"]["sheet-forms"].clone();
    let label = "//restricted.invalid/private?k=K1";
    context["styleSheets"]["h"] = json!({"sessionId":"S","revision":"r1","frameId":"top","loaderId":"L1","visibility":"public","isInline":true,"origin":"regular","sourceURL":label,"hasSourceURL":true});
    let header = json!({"styleSheetId":"h","frameId":"top","isInline":true,"sourceURL":label,"origin":"regular","hasSourceURL":true});
    let got = event("CSS.styleSheetAdded", json!({ "header": header }), &context);
    assert_eq!(
        got["params"]["header"]["sourceURL"],
        json!("http://restricted.invalid"),
        "{got}"
    );
}
