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
        observed: Some(slicc_browsers::engine::Observation {
            revision: "r".into(),
            mixed: false,
        }),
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

mod released_aggregate_layouts {
    include!("testdata/released-layout/aggregates.rs");
}

mod released_measured_layout {
    include!("testdata/released-layout/consumer.rs");
    #[test]
    fn exact_external_literal_and_pattern() {
        main();
    }
}

#[test]
fn released_observation_literal_and_interval_projection() {
    use slicc_browsers::engine::{MeasuredPage, MeasuredReply, Observation, PageFrame};
    let e = Engine::embedded().unwrap();
    let observed = Observation {
        revision: "r1".into(),
        mixed: false,
    };
    let reply = MeasuredReply {
        method: "Page.captureScreenshot".into(),
        result: json!({"data":"fixture"}),
        observed: Some(observed),
        page: MeasuredPage {
            revision: Some("r1".into()),
            frames: vec![PageFrame::new("root", "https://example.test/").into()],
            ..Default::default()
        },
        ..Default::default()
    };
    assert_eq!(
        json!(e.project_reply(reply.clone()).unwrap()),
        json!({"result":{"data":"fixture"}})
    );
    assert_eq!(
        json!(e
            .project_interval_reply(
                reply
                    .with_mapped_page()
                    .map_observation(|o| o.with_failed_child(true))
                    .try_into()
                    .unwrap()
            )
            .unwrap())["action"],
        "refuse"
    );
}

#[test]
fn mapped_facts_round_trip_without_changing_legacy_decisions() {
    use slicc_browsers::engine::{DispatchFacts, MappedDispatchFacts, MappedReply, MeasuredReply};
    let e = Engine::embedded().unwrap();
    let v: serde_json::Value = serde_json::from_str(slicc_browsers::ENGINE_VECTORS).unwrap();
    let wire = json!({"method":"Target.attachToTarget","params":{"targetId":"sibling","flatten":true},"page":v["pages"]["attach-identity"],"addressed":v["proofs"]["attach-identity-page-same-spelling"]});
    let mapped: MappedDispatchFacts = serde_json::from_value(wire.clone()).unwrap();
    let round: MappedDispatchFacts = serde_json::from_value(json!(&mapped)).unwrap();
    assert_eq!(json!(&round)["page"]["frames"][3]["targetId"], "sibling");
    assert_eq!(
        json!(e.mapped_command(&round).unwrap()),
        json!({"action":"allow","replyFilter":"guardedAttachment"})
    );
    let mut legacy_wire = wire.clone();
    for f in legacy_wire["page"]["frames"].as_array_mut().unwrap() {
        f.as_object_mut().unwrap().remove("targetId");
    }
    let legacy: DispatchFacts = serde_json::from_value(legacy_wire).unwrap();
    assert_eq!(json!(e.command(&legacy).unwrap())["action"], "refuse");
    let normalized = MappedDispatchFacts::from(legacy.clone());
    assert_eq!(
        e.command(&legacy).unwrap(),
        e.mapped_command(&normalized).unwrap()
    );
    assert_eq!(
        json!(e.measured_page(&legacy.page).unwrap()),
        json!(e.mapped_page(&normalized.page).unwrap())
    );
    let event = DispatchFacts {
        method: "Page.loadEventFired".into(),
        params: json!({"timestamp":1}),
        ..legacy
    };
    assert_eq!(
        json!(e.event(&event).unwrap()),
        json!(e.mapped_event(&event.clone().into()).unwrap())
    );
    for invalid in ["", "oopif"] {
        let mut bad = wire.clone();
        bad["page"]["frames"][3]["targetId"] = json!(invalid);
        assert!(e
            .mapped_command(&serde_json::from_value(bad).unwrap())
            .is_err());
    }
    let reply = json!({"method":"Page.captureScreenshot","params":{},"page":v["pages"]["failedChildRecovered"],"result":{"data":"fixture"},"observed":{"revision":"r1","mixed":false,"failedChild":true}});
    let rich: MappedReply = serde_json::from_value(reply.clone()).unwrap();
    assert_eq!(json!(&rich)["observed"]["failedChild"], true);
    assert_eq!(
        json!(e
            .project_mapped_reply(serde_json::from_value(json!(rich)).unwrap())
            .unwrap())["action"],
        "refuse"
    );
    let mut old = reply;
    old["observed"]
        .as_object_mut()
        .unwrap()
        .remove("failedChild");
    let f: MeasuredReply = serde_json::from_value(old.clone()).unwrap();
    use slicc_browsers::engine::IntervalReply;
    let unmeasured: MappedReply = serde_json::from_value(old.clone()).unwrap();
    assert!(json!(unmeasured)["observed"].get("failedChild").is_none());
    assert!(serde_json::from_value::<IntervalReply>(old.clone()).is_err());
    let mut measured = old.clone();
    measured["observed"]["failedChild"] = json!(false);
    let negative: MappedReply = serde_json::from_value(measured.clone()).unwrap();
    assert_eq!(json!(&negative)["observed"]["failedChild"], false);
    assert_eq!(
        json!(e.project_mapped_reply(negative).unwrap()),
        json!(e.project_reply(f.clone()).unwrap())
    );
    measured["observed"]["failedChild"] = json!(null);
    assert!(serde_json::from_value::<MappedReply>(measured.clone()).is_err());
    measured.as_object_mut().unwrap().remove("observed");
    assert!(serde_json::from_value::<IntervalReply>(measured).is_err());
    assert_eq!(
        json!(e.project_reply(f).unwrap()),
        json!(e
            .project_mapped_reply(serde_json::from_value(old).unwrap())
            .unwrap())
    );
}

#[test]
fn rich_reply_wire_contract() {
    use serde_json::{from_str, from_value, Value};
    use slicc_browsers::engine::{IntervalReply, MappedReply};
    let engine = Engine::embedded().unwrap();
    let base: Value = from_str(include_str!("testdata/mapped-reply/reply.json")).unwrap();
    let cases: Vec<Value> = from_str(include_str!("testdata/mapped-reply/cases.json")).unwrap();
    for case in cases {
        let mut input = base.clone();
        input.as_object_mut().unwrap().remove("observed");
        input
            .as_object_mut()
            .unwrap()
            .extend(case["fields"].as_object().unwrap().clone());
        let m = from_value::<MappedReply>(input.clone());
        let i = from_value::<IntervalReply>(input.clone());
        assert_eq!(m.is_ok(), case["mapped"]);
        assert_eq!(i.is_ok(), case["interval"]);
        if let Ok(mapped) = m {
            let wire = json!(&mapped);
            assert_eq!(wire["observed"], input["observed"]);
            assert_eq!(wire["page"]["frames"][0]["targetId"], "page");
            let decision = json!(engine.project_mapped_reply(mapped).unwrap());
            assert_eq!(
                decision["action"] == "refuse",
                input["observed"]["failedChild"] == true
            );
            if let Ok(interval) = i {
                assert_eq!(json!(&interval), wire);
                assert_eq!(
                    json!(engine.project_interval_reply(interval).unwrap()),
                    decision
                );
            }
        }
    }
    let v: Value = from_str(slicc_browsers::ENGINE_VECTORS).unwrap();
    let mut input = json!({"method":"Target.attachToTarget","params":{"targetId":"top","flatten":true},"result":{"sessionId":"new","discard":true},"addressed":v["proofs"]["recordedRoot"],"observed":{"revision":"r1","mixed":false,"failedChild":true},"page":v["pages"]["failedChildOrdinarySibling"]});
    for present in [true, false] {
        if !present {
            for f in input["page"]["frames"].as_array_mut().unwrap() {
                f.as_object_mut().unwrap().remove("targetId");
            }
        }
        let i = from_value::<IntervalReply>(input.clone()).unwrap();
        let decision = json!(engine.project_interval_reply(i).unwrap());
        if present {
            assert_eq!(decision, json!({"result":{"sessionId":"new"}}));
        } else {
            assert_eq!(decision["action"], "refuse");
        }
    }
    input["page"]["frames"][0]["targetId"] = Value::Null;
    assert!(from_value::<IntervalReply>(input).is_err());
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
        assert_eq!(e.mapped_page(&page).unwrap_err(), msg, "{}", row["id"]);
        let f = json!({"page":page,"method":"Page.getFrameTree","result":{}});
        assert_eq!(
            e.project_mapped_reply(serde_json::from_value(f).unwrap())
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
                .mapped_page(&serde_json::from_value(page.unwrap()).unwrap())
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
                        .project_mapped_reply(serde_json::from_value(facts).unwrap())
                        .unwrap()),
                    "command" => json!(e
                        .mapped_command(&serde_json::from_value(facts).unwrap())
                        .unwrap()),
                    _ => json!(e
                        .mapped_event(&serde_json::from_value(facts).unwrap())
                        .unwrap()),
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
        let got = json!(e
            .mapped_event(&serde_json::from_value(facts).unwrap())
            .unwrap());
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
