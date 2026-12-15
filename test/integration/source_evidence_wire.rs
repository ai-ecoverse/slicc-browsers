use serde_json::{json, Value};
use slicc_browsers::engine::{Engine, SourceEvidenceFacts};

fn subject(kind: &str, id: &str, frame: &str, loader: &str) -> Value {
    let mut v = json!({"kind":kind,"id":id,"document":{"sessionId":"A1","targetId":"T","frameId":frame,"loaderId":loader,"revision":"r0"}});
    if kind == "script" {
        v["executionContextId"] = json!(8);
        v["uniqueId"] = json!("page-world");
        v["generation"] = json!("0");
    }
    v
}

fn source(s: &Value, phase: &str, publication: Value) -> Value {
    let mut row = json!({"stage":phase,"captured":s,"current":{"subject":s,"published":publication,"ambiguous":false}});
    if phase == "use" {
        row["through"] = json!("2");
    }
    row
}

pub(crate) fn fixture() -> Value {
    let d = json!({"frameId":"T","loaderId":"L0","revision":"r0","sessionId":"A1"});
    let mut script = d.clone();
    script["visibility"] = json!("public");
    script["executionContextId"] = json!(8);
    script["url"] = json!("https://example.test/script.js");
    script["embedderName"] = script["url"].clone();
    let mut sheet = d.clone();
    sheet["frameId"] = json!("F");
    sheet["loaderId"] = json!("L2");
    sheet["visibility"] = json!("public");
    sheet["sourceURL"] = json!("https://frame.invalid/style.css");
    sheet["origin"] = json!("regular");
    sheet["isInline"] = json!(false);
    let mut world = d.clone();
    world["id"] = json!(8);
    world["uniqueId"] = json!("page-world");
    world["generation"] = json!("0");
    world["visibility"] = json!("public");
    world["origin"] = json!("https://example.test");
    world["isDefault"] = json!(true);
    let a = subject("script", "s", "T", "L0");
    let b = subject("styleSheet", "h", "F", "L2");
    json!({"page":{"frames":[{"id":"T","url":"https://example.test/","securityOrigin":"https://example.test","loaderId":"L0"},{"id":"F","parentId":"T","url":"https://frame.invalid/","securityOrigin":"https://frame.invalid","loaderId":"L2"}],"revision":"r0"},"addressed":{"level":"page","visibility":"public","sessionId":"A1","targetId":"T","revision":"r0","frame":d,"boundFrames":["T","F"],"documentLocked":false,"scripts":{"s":script},"styleSheets":{"h":sheet},"sourceWorlds":{"page-world":world}},"sources":[source(&a,"announcement",Value::Null),source(&a,"use",json!("1")),source(&b,"use",json!("2"))]})
}

fn assess(e: &Engine, v: Value) -> Result<Value, String> {
    let f: SourceEvidenceFacts = serde_json::from_value(v).map_err(|e| e.to_string())?;
    serde_json::to_value(e.source_evidence(&f)?).map_err(|e| e.to_string())
}
fn value(record: &str, kind: &str) -> Value {
    json!({"record":record,"observation":{"kind":kind}})
}
fn unmatched() -> Value {
    value("unmatched", "unmatched")
}
fn set(v: &mut Value, path: &str, new: Value) {
    *v.pointer_mut(path).unwrap() = new;
}
pub(crate) fn engine() -> Engine {
    Engine::embedded()
        .unwrap()
        .try_with_extra_origins(&["https://restricted.invalid".into()])
        .unwrap()
}

#[test]
fn engine_separates_record_publication_from_a_network_observation() {
    let e = engine();
    let v = fixture();
    assert_eq!(
        assess(&e, v.clone()).unwrap(),
        json!([
            value("announcement", "unattributed"),
            value("published", "unattributed"),
            value("published", "unattributed")
        ])
    );
    let mut v = v;
    v["addressed"]
        .as_object_mut()
        .unwrap()
        .remove("sourceWorlds");
    assert_eq!(
        assess(&e, v).unwrap(),
        json!([unmatched(), unmatched(), value("published", "unattributed")])
    );
}

#[test]
fn newly_announced_and_later_uses_have_different_publication_requirements() {
    let e = engine();
    let mut v = fixture();
    for row in v["sources"].as_array_mut().unwrap() {
        row["current"]["ambiguous"] = json!(true);
    }
    assert_eq!(
        assess(&e, v).unwrap(),
        json!([
            value("announcement", "unattributed"),
            value("ambiguous", "unattributed"),
            value("ambiguous", "unattributed")
        ])
    );
    let mut v = fixture();
    v["sources"][1]["current"]["published"] = Value::Null;
    v["sources"][2]["through"] = json!("1");
    assert_eq!(
        assess(&e, v).unwrap(),
        json!([
            value("announcement", "unattributed"),
            value("unissued", "unattributed"),
            value("afterCut", "unattributed")
        ])
    );
}

#[test]
fn actual_page_placement_and_bound_owner_are_required() {
    let e = engine();
    for (k, v) in [
        ("/addressed/targetId", json!("peer")),
        ("/addressed/visibility", json!("private")),
        ("/addressed/level", json!("browser")),
        ("/addressed/documentLocked", json!(true)),
        ("/page/revision", json!("new")),
        (
            "/page/frames/0/securityOrigin",
            json!("https://restricted.invalid"),
        ),
    ] {
        let mut f = fixture();
        set(&mut f, k, v);
        assert_eq!(
            assess(&e, f).unwrap(),
            json!([unmatched(), unmatched(), unmatched()]),
            "{k}"
        );
    }
    for (k, v) in [
        ("/addressed/boundFrames", json!(["T"])),
        ("/addressed/styleSheets/h/loaderId", json!("replaced")),
        (
            "/page/frames/1/securityOrigin",
            json!("https://restricted.invalid"),
        ),
        ("/addressed/styleSheets/h/visibility", json!("private")),
    ] {
        let mut f = fixture();
        set(&mut f, k, v);
        assert_eq!(
            assess(&e, f).unwrap(),
            json!([
                value("announcement", "unattributed"),
                value("published", "unattributed"),
                unmatched()
            ]),
            "{k}"
        );
    }
}

#[test]
fn world_evidence_cannot_be_inferred_from_a_display_id() {
    let e = engine();
    for (k, v) in [
        ("id", json!(9)),
        ("uniqueId", json!("different")),
        ("generation", json!("1")),
        ("sessionId", json!("A2")),
        ("frameId", json!("F")),
        ("loaderId", json!("other")),
        ("visibility", json!("private")),
        ("origin", json!("https://restricted.invalid")),
        ("isDefault", json!(null)),
    ] {
        let mut f = fixture();
        f["addressed"]["sourceWorlds"]["page-world"][k] = v;
        assert_eq!(
            assess(&e, f).unwrap(),
            json!([unmatched(), unmatched(), value("published", "unattributed")]),
            "{k}"
        );
    }
}

#[test]
fn source_world_matching_is_not_execution_authority() {
    let e = engine();
    let mut f = fixture();
    let w = &mut f["addressed"]["sourceWorlds"]["page-world"];
    w["isDefault"] = json!(false);
    assert_eq!(
        assess(&e, f.clone()).unwrap()[1],
        value("published", "unattributed")
    );
    f["addressed"]["sourceWorlds"]["page-world"]["origin"] = json!("");
    assert_eq!(assess(&e, f.clone()).unwrap()[1], unmatched());
    let w = &mut f["addressed"]["sourceWorlds"]["page-world"];
    w["createdWorld"] = json!({"sessionId":"A1","revision":"r0","frameId":"T","loaderId":"L0","uniqueId":"page-world","generation":"0","id":8});
    assert_eq!(
        assess(&e, f.clone()).unwrap()[1],
        value("published", "unattributed")
    );
    f["addressed"]["sourceWorlds"]["page-world"]["createdWorld"]["generation"] = json!("1");
    assert_eq!(assess(&e, f).unwrap()[1], unmatched());
}

#[test]
fn decimal_clocks_are_lossless_and_bad_wire_facts_are_not_unknown_history() {
    let e = engine();
    let mut f = fixture();
    f["sources"][1]["through"] = json!("18446744073709551614");
    f["sources"][1]["current"]["published"] = json!("18446744073709551615");
    assert_eq!(assess(&e, f).unwrap()[1], value("afterCut", "unattributed"));
    for v in [
        json!("01"),
        json!(""),
        json!("18446744073709551616"),
        json!(2),
        json!(null),
        json!("-1"),
    ] {
        let mut f = fixture();
        f["sources"][1]["through"] = v;
        assert!(assess(&e, f).is_err());
    }
    for k in ["watch", "adverse", "unrecognized"] {
        let mut f = fixture();
        f["sources"][1][k] = json!({});
        assert!(assess(&e, f).is_err(), "{k}");
    }
    let mut f = fixture();
    f["sources"][1]["current"]["published"] = json!("0");
    assert!(assess(&e, f).is_err());
}

#[test]
fn a_document_watch_must_match_the_reported_embedder_and_current_guardian() {
    let e = engine();
    let mut f = fixture();
    let url = "https://example.test/";
    let s = &f["sources"][1]["captured"];
    let w = json!({"document":s["document"],"observer":"private-1","sequence":"1","originalURL":"https://example.test/#start","navigationSeenBeforeCommit":true,"matchingScriptRequestSeen":false});
    f["sources"][1]["watch"] = json!({"guardianSession":"private-1","captured":w,"current":w});
    let r = &mut f["addressed"]["scripts"]["s"];
    r["embedderName"] = json!(url);
    r["url"] = json!(url);
    assert_eq!(
        assess(&e, f.clone()).unwrap()[1],
        value("published", "documentWatch")
    );
    let mut missed = f.clone();
    missed["sources"][1]["watch"]["current"]["matchingScriptRequestSeen"] = json!(true);
    assert_eq!(
        assess(&e, missed).unwrap()[1],
        value("published", "unattributed")
    );
    f["addressed"]["scripts"]["s"]
        .as_object_mut()
        .unwrap()
        .remove("embedderName");
    assert_eq!(
        assess(&e, f.clone()).unwrap()[1],
        value("published", "unattributed")
    );
    f["addressed"]["scripts"]["s"]["hasSourceURL"] = json!(true);
    assert_eq!(assess(&e, f.clone()).unwrap()[1], unmatched());
    f["addressed"]["scripts"]["s"]["embedderName"] = json!("");
    assert_eq!(
        assess(&e, f).unwrap()[1],
        value("published", "unattributed")
    );
}

#[test]
fn optional_flags_do_not_mint_or_replace_a_source_identity() {
    let e = engine();
    let mut f = fixture();
    f["addressed"]["scripts"]["s"]["hasSourceURL"] = json!("not a flag");
    assert_eq!(
        assess(&e, f.clone()).unwrap()[1],
        value("published", "unattributed")
    );
    f["addressed"]["scripts"]["s"]
        .as_object_mut()
        .unwrap()
        .remove("embedderName");
    assert_eq!(assess(&e, f.clone()).unwrap()[1], unmatched());
    let sheet = &mut f["addressed"]["styleSheets"]["h"];
    sheet["isInline"] = json!(true);
    sheet["hasSourceURL"] = json!("not a flag");
    assert_eq!(assess(&e, f.clone()).unwrap()[2], unmatched());
    let sheet = f["addressed"]["styleSheets"]["h"].as_object_mut().unwrap();
    sheet.remove("isInline");
    sheet.remove("hasSourceURL");
    assert_eq!(
        assess(&e, f).unwrap()[2],
        value("published", "unattributed")
    );
    for id in [0, 9_007_199_254_740_992_i64] {
        let mut f = fixture();
        f["addressed"]["sourceWorlds"]["page-world"]["id"] = json!(id);
        f["addressed"]["scripts"]["s"]["executionContextId"] = json!(id);
        f["sources"][1]["captured"]["executionContextId"] = json!(id);
        f["sources"][1]["current"]["subject"]["executionContextId"] = json!(id);
        assert_eq!(assess(&e, f).unwrap()[1], unmatched());
    }
}

#[test]
fn adverse_observations_retain_their_original_scope() {
    let e = engine();
    let mut f = fixture();
    let s = f["sources"][1]["captured"].clone();
    let negative = json!({"subject":s,"reason":"sourceMap"});
    let contrary =
        json!({"record":"published","observation":{"kind":"contrary","reason":"sourceMap"}});
    f["sources"][1]["adverse"] = negative.clone();
    f["sources"][2]["adverse"] = negative;
    assert_eq!(
        assess(&e, f).unwrap(),
        json!([
            value("announcement", "unattributed"),
            contrary,
            value("published", "unattributed")
        ])
    );
    for (key, val, reason) in [
        (
            "embedderName",
            json!("https://restricted.invalid/a"),
            "resource",
        ),
        (
            "finalURL",
            json!("https://restricted.invalid/end"),
            "resource",
        ),
        (
            "debugSymbols",
            json!([{"externalURL":"https://restricted.invalid/a"}]),
            "debugSymbols",
        ),
        (
            "sourceMapURL",
            json!("https://restricted.invalid/map"),
            "sourceMap",
        ),
    ] {
        let mut f = fixture();
        f["addressed"]["scripts"]["s"][key] = val;
        assert_eq!(
            assess(&e, f).unwrap()[1],
            json!({"record":"published","observation":{"kind":"contrary","reason":reason}})
        );
    }
}
