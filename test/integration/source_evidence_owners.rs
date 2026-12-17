use super::source_evidence_wire::{engine, fixture};
use serde_json::{json, Value};
use slicc_browsers::engine::{DispatchFacts, Engine, MeasuredReply, SourceEvidenceFacts};

const URL: &str = "https://example.test/script.js";

fn receipt(frame: &str, loader: &str) -> Value {
    json!({"sessionId":"A1","revision":"r0","frameId":frame,"loaderId":loader})
}

fn opaque(root: &str) -> Value {
    let mut v = fixture();
    v["page"]["frames"][0]["url"] = json!(root);
    v["page"]["frames"][0]["securityOrigin"] = json!("://");
    v["page"]["frames"][1]["url"] = json!("data:text/html,<p>");
    v["page"]["frames"][1]["securityOrigin"] = json!("://");
    v["addressed"]["sourceWorlds"]["page-world"]["origin"] = json!("null");
    v["addressed"]["opaqueDocuments"] = json!({"F":receipt("F","L2")});
    let mut root_receipt = receipt("T", "L0");
    root_receipt["uniqueId"] = json!("page-world");
    if root == "about:blank" {
        v["addressed"]["ownedBlank"] = root_receipt;
    } else {
        v["addressed"]["opaqueDocuments"]["T"] = root_receipt;
    }
    let sources = v["sources"].clone();
    v["addressed"]["sourceEvidence"] = json!([sources[1], sources[2]]);
    v
}

fn assess(e: &Engine, v: &Value) -> Value {
    let f: SourceEvidenceFacts = serde_json::from_value(
        json!({"page":v["page"],"addressed":v["addressed"],"sources":v["sources"]}),
    )
    .unwrap();
    serde_json::to_value(e.source_evidence(&f).unwrap()).unwrap()
}

fn command(e: &Engine, v: &Value) -> Value {
    let f: DispatchFacts = serde_json::from_value(json!({"method":"Debugger.getScriptSource","params":{"scriptId":"s"},"page":v["page"],"addressed":v["addressed"]})).unwrap();
    serde_json::to_value(e.command(&f).unwrap()).unwrap()
}

fn event(e: &Engine, v: &Value, method: &str, params: Value) -> Value {
    let f: DispatchFacts = serde_json::from_value(
        json!({"method":method,"params":params,"page":v["page"],"context":v["addressed"]}),
    )
    .unwrap();
    serde_json::to_value(e.event(&f).unwrap()).unwrap()
}

fn rows(e: &Engine, v: &Value, method: &str, list: &str, row: Value) -> Value {
    let f: MeasuredReply = serde_json::from_value(json!({"method":method,"params":{},"result":{"timestamp":1,list:[row]},"page":v["page"],"observed":{"revision":"r0","mixed":false},"addressed":v["addressed"]})).unwrap();
    serde_json::to_value(e.measured_reply(f).unwrap()).unwrap()["result"][list].clone()
}

fn script_rows(e: &Engine, v: &Value) -> Value {
    rows(
        e,
        v,
        "Profiler.takePreciseCoverage",
        "result",
        json!({"scriptId":"s","url":URL,"functions":[]}),
    )
}

fn sheet_rows(e: &Engine, v: &Value) -> Value {
    rows(
        e,
        v,
        "CSS.takeCoverageDelta",
        "coverage",
        json!({"styleSheetId":"h","startOffset":0,"endOffset":1,"used":true}),
    )
}

fn parsed(e: &Engine, v: &Value) -> Value {
    event(
        e,
        v,
        "Debugger.scriptParsed",
        json!({"scriptId":"s","executionContextId":8,"url":URL,"embedderName":URL,"executionContextAuxData":{"frameId":"T","isDefault":true,"type":"default"}}),
    )
}

fn sheet_added(e: &Engine, v: &Value) -> Value {
    event(
        e,
        v,
        "CSS.styleSheetAdded",
        json!({"header":{"styleSheetId":"h","frameId":"F","sourceURL":"https://frame.invalid/style.css","origin":"regular","isInline":false}}),
    )
}

fn published() -> Value {
    json!({"record":"published","observation":{"kind":"unattributed"}})
}

fn unmatched() -> Value {
    json!({"record":"unmatched","observation":{"kind":"unmatched"}})
}

fn announce(mut v: Value) -> Value {
    let sources = v["sources"].clone();
    let mut sheet = sources[2].clone();
    sheet["stage"] = json!("announcement");
    sheet.as_object_mut().unwrap().remove("through");
    v["addressed"]["sourceEvidence"] = json!([sources[0], sheet]);
    v
}

fn remove(v: &mut Value, key: &str) {
    v["addressed"].as_object_mut().unwrap().remove(key);
}

#[test]
fn an_opaque_root_with_its_receipt_owns_assessed_sources() {
    let e = engine();
    for root in ["about:blank", "about:srcdoc"] {
        let v = opaque(root);
        assert_eq!(
            assess(&e, &v),
            json!([
                {"record":"announcement","observation":{"kind":"unattributed"}},
                published(),
                published()
            ]),
            "{root}"
        );
        assert_eq!(
            command(&e, &v),
            json!({"action":"allow","replyFilter":"publicScriptSource"}),
            "{root}"
        );
        assert_eq!(script_rows(&e, &v).as_array().unwrap().len(), 1, "{root}");
        assert_eq!(sheet_rows(&e, &v).as_array().unwrap().len(), 1, "{root}");
        let announced = announce(v);
        assert_eq!(parsed(&e, &announced), json!({"action":"pass"}), "{root}");
        assert_eq!(
            sheet_added(&e, &announced),
            json!({"action":"pass"}),
            "{root}"
        );
    }
}

#[test]
fn without_its_receipt_an_opaque_document_owns_nothing() {
    let e = engine();
    for (root, key) in [
        ("about:blank", "ownedBlank"),
        ("about:srcdoc", "opaqueDocuments"),
    ] {
        let mut v = opaque(root);
        remove(&mut v, key);
        assert_eq!(
            assess(&e, &v),
            json!([unmatched(), unmatched(), unmatched()])
        );
        assert_eq!(
            command(&e, &v),
            json!({"action":"refuse","reason":"surface.protected"})
        );
        assert_eq!(parsed(&e, &announce(v)), json!({"action":"drop"}));
    }
    let mut v = opaque("about:blank");
    v["addressed"]["opaqueDocuments"] = json!({"T":receipt("T","L0")});
    assert_eq!(
        assess(&e, &v),
        json!([
            {"record":"announcement","observation":{"kind":"unattributed"}},
            published(),
            unmatched()
        ])
    );
    assert_eq!(sheet_rows(&e, &v), json!([]));
    assert_eq!(sheet_added(&e, &announce(v)), json!({"action":"drop"}));
}

#[test]
fn an_opaque_world_counts_only_as_the_default_world_of_a_receipted_root() {
    let e = engine();
    let mut v = opaque("about:blank");
    v["addressed"]["sourceWorlds"]["page-world"]["isDefault"] = json!(false);
    assert_eq!(assess(&e, &v)[1], unmatched());
    assert_eq!(
        command(&e, &v),
        json!({"action":"refuse","reason":"surface.protected"})
    );
    let mut v = opaque("about:blank");
    v["page"]["frames"][0]["url"] = json!("data:text/html,<p>");
    assert_eq!(assess(&e, &v)[1], unmatched());
    let mut v = fixture();
    v["addressed"]["sourceWorlds"]["page-world"]["origin"] = json!("null");
    v["addressed"]["ownedBlank"] = receipt("T", "L0");
    v["addressed"]["opaqueDocuments"] = json!({"T":receipt("T","L0")});
    assert_eq!(assess(&e, &v)[1], unmatched());
}

#[test]
fn an_opaque_world_is_bound_to_the_root_receipt_unique_id() {
    let e = engine();
    for (root, at) in [
        ("about:blank", "/addressed/ownedBlank"),
        ("about:srcdoc", "/addressed/opaqueDocuments/T"),
    ] {
        for unique in [Some(json!("other-world")), None] {
            let mut v = opaque(root);
            let receipt = v.pointer_mut(at).unwrap();
            match &unique {
                Some(u) => receipt["uniqueId"] = u.clone(),
                None => {
                    receipt.as_object_mut().unwrap().remove("uniqueId");
                }
            }
            assert_eq!(assess(&e, &v)[1], unmatched(), "{root} {unique:?}");
            assert_eq!(assess(&e, &v)[2], published(), "{root} {unique:?}");
            assert_eq!(
                command(&e, &v),
                json!({"action":"refuse","reason":"surface.protected"}),
                "{root} {unique:?}"
            );
            assert_eq!(script_rows(&e, &v), json!([]), "{root} {unique:?}");
            assert_eq!(
                parsed(&e, &announce(v)),
                json!({"action":"drop"}),
                "{root} {unique:?}"
            );
        }
    }
}

#[test]
fn an_opaque_child_never_owns_a_script() {
    let e = engine();
    let mut v = opaque("about:blank");
    for k in ["frameId", "loaderId"] {
        let to = v["addressed"]["styleSheets"]["h"][k].clone();
        v["addressed"]["scripts"]["s"][k] = to.clone();
        v["addressed"]["sourceWorlds"]["page-world"][k] = to.clone();
        for i in 0..2 {
            for at in ["captured", "current/subject"] {
                *v.pointer_mut(&format!("/sources/{i}/{at}/document/{k}"))
                    .unwrap() = to.clone();
            }
        }
    }
    let sources = v["sources"].clone();
    v["addressed"]["sourceEvidence"] = json!([sources[1], sources[2]]);
    assert_eq!(assess(&e, &v)[1], unmatched());
    assert_eq!(
        command(&e, &v),
        json!({"action":"refuse","reason":"surface.protected"})
    );
    assert_eq!(script_rows(&e, &v), json!([]));
    assert_eq!(sheet_rows(&e, &v).as_array().unwrap().len(), 1);
}

#[test]
fn inspector_and_injected_sheets_take_an_assessment_like_other_sheets() {
    let e = engine();
    for origin in ["inspector", "injected"] {
        let mut v = fixture();
        v["addressed"]["styleSheets"]["h"]["origin"] = json!(origin);
        let sources = v["sources"].clone();
        v["addressed"]["sourceEvidence"] = json!([sources[2]]);
        assert_eq!(assess(&e, &v)[2], published(), "{origin}");
        assert_eq!(sheet_rows(&e, &v).as_array().unwrap().len(), 1, "{origin}");
        let mut announced = announce(v.clone());
        announced["addressed"]["styleSheets"]["h"]["origin"] = json!(origin);
        let header = json!({"header":{"styleSheetId":"h","frameId":"F","sourceURL":"https://frame.invalid/style.css","origin":origin,"isInline":false}});
        assert_eq!(
            event(&e, &announced, "CSS.styleSheetAdded", header.clone()),
            json!({"action":"pass"}),
            "{origin}"
        );
        v["addressed"]["styleSheets"]["h"]["documentLocked"] = json!(true);
        assert_eq!(assess(&e, &v)[2], unmatched(), "{origin}");
        assert_eq!(sheet_rows(&e, &v), json!([]), "{origin}");
        let mut protected = v.clone();
        protected["addressed"]["styleSheets"]["h"]["documentLocked"] = json!(false);
        protected["page"]["frames"][1]["url"] = json!("https://vault.sliccy.ai/");
        protected["page"]["frames"][1]["securityOrigin"] = json!("https://vault.sliccy.ai");
        assert_eq!(assess(&e, &protected)[2], unmatched(), "{origin}");
    }
}

fn annotated(mut v: Value) -> Value {
    let sheet = &mut v["addressed"]["styleSheets"]["h"];
    sheet["hasSourceURL"] = json!(true);
    sheet["sourceURL"] = json!("https://restricted.invalid/style.css");
    v
}

fn annotated_header(flag: Value) -> Value {
    json!({"header":{"styleSheetId":"h","frameId":"F","sourceURL":"https://restricted.invalid/style.css","origin":"regular","isInline":false,"hasSourceURL":flag}})
}

fn annotated_cut() -> Value {
    let mut params = annotated_header(json!(true));
    params["header"]["sourceURL"] = json!("https://restricted.invalid");
    json!({"action":"rewrite","params":params})
}

fn contrary(reason: &str) -> Value {
    json!({"record":"published","observation":{"kind":"contrary","reason":reason}})
}

#[test]
fn a_sheet_named_by_a_source_url_comment_is_judged_like_an_inline_sheet() {
    let e = engine();
    let mut v = annotated(fixture());
    let added = |v: &Value, flag| event(&e, v, "CSS.styleSheetAdded", annotated_header(flag));
    assert_eq!(sheet_rows(&e, &v).as_array().unwrap().len(), 1);
    assert_eq!(added(&v, json!(true)), annotated_cut());
    assert_eq!(added(&v, json!(false)), json!({"action":"drop"}));
    let sources = v["sources"].clone();
    v["addressed"]["sourceEvidence"] = json!([sources[2]]);
    assert_eq!(assess(&e, &v)[2], published());
    assert_eq!(sheet_rows(&e, &v).as_array().unwrap().len(), 1);
    let mut inline = v.clone();
    inline["addressed"]["styleSheets"]["h"]["isInline"] = json!(true);
    assert_eq!(assess(&e, &inline), assess(&e, &v));
    let mut redirected = v.clone();
    redirected["addressed"]["styleSheets"]["h"]["redirected"] = json!(true);
    assert_eq!(assess(&e, &redirected)[2], published());
    assert_eq!(sheet_rows(&e, &redirected).as_array().unwrap().len(), 1);
    for (key, value, reason) in [
        (
            "finalURL",
            json!("chrome-extension://abcdefghijklmnopabcdefghijklmnop/end.css"),
            "resource",
        ),
        (
            "sourceMapURL",
            json!("chrome-extension://abcdefghijklmnopabcdefghijklmnop/map"),
            "sourceMap",
        ),
    ] {
        let mut marked = v.clone();
        marked["addressed"]["styleSheets"]["h"][key] = value;
        assert_eq!(assess(&e, &marked)[2], contrary(reason), "{key}");
    }
    let mut marked = v.clone();
    marked["sources"][2]["adverse"] =
        json!({"subject":marked["sources"][2]["captured"],"reason":"resource"});
    assert_eq!(assess(&e, &marked)[2], contrary("resource"));
}

#[test]
fn a_measured_final_url_still_decides_a_sheet_named_by_a_source_url_comment() {
    let e = engine();
    let mut v = annotated(fixture());
    let sources = v["sources"].clone();
    v["addressed"]["sourceEvidence"] = json!([sources[2]]);
    for redirected in [None, Some(true), Some(false)] {
        for (url, kept) in [
            (json!("https://example.test/end.css"), true),
            (json!("https://restricted.invalid/end"), true),
            (json!("https://vault.sliccy.ai/end.css"), true),
            (
                json!("chrome-extension://abcdefghijklmnopabcdefghijklmnop/end.css"),
                false,
            ),
            (json!("not a URL"), false),
            (json!(""), false),
            (json!(7), false),
        ] {
            let mut c = v.clone();
            let sheet = &mut c["addressed"]["styleSheets"]["h"];
            sheet["finalURL"] = url.clone();
            if let Some(flag) = redirected {
                sheet["redirected"] = json!(flag);
            }
            let label = format!("{url} {redirected:?}");
            let decision = if kept {
                annotated_cut()
            } else {
                json!({"action":"drop"})
            };
            assert_eq!(
                sheet_rows(&e, &c).as_array().unwrap().len(),
                usize::from(kept),
                "{label}"
            );
            assert_eq!(
                event(&e, &c, "CSS.styleSheetAdded", annotated_header(json!(true))),
                decision,
                "{label}"
            );
            assert_eq!(assess(&e, &c)[2] == published(), kept, "{label}");
        }
    }
}

#[test]
fn a_sheet_named_by_a_source_url_comment_keeps_every_other_sheet_check() {
    let e = engine();
    let mut v = annotated(fixture());
    let sources = v["sources"].clone();
    v["addressed"]["sourceEvidence"] = json!([sources[2]]);
    for (key, value) in [
        ("hasSourceURL", json!("true")),
        ("hasSourceURL", Value::Null),
        ("isInline", json!("false")),
        ("visibility", json!("private")),
        ("documentLocked", json!(true)),
        ("loaderId", json!("L9")),
        ("sessionId", json!("other")),
    ] {
        let mut c = v.clone();
        c["addressed"]["styleSheets"]["h"][key] = value.clone();
        assert_eq!(assess(&e, &c)[2], unmatched(), "{key} {value}");
        assert_eq!(sheet_rows(&e, &c), json!([]), "{key} {value}");
    }
    let mut absent = v.clone();
    absent["addressed"]["styleSheets"]["h"]
        .as_object_mut()
        .unwrap()
        .remove("isInline");
    assert_eq!(assess(&e, &absent)[2], unmatched());
    assert_eq!(sheet_rows(&e, &absent), json!([]));
    let mut protected = v.clone();
    protected["page"]["frames"][1]["url"] = json!("https://vault.sliccy.ai/");
    protected["page"]["frames"][1]["securityOrigin"] = json!("https://vault.sliccy.ai");
    assert_eq!(assess(&e, &protected)[2], unmatched());
    let mut locked = v.clone();
    locked["addressed"]["documentLocked"] = json!(true);
    assert_eq!(assess(&e, &locked)[2], unmatched());
    let mut script = v.clone();
    let s = &mut script["addressed"]["scripts"]["s"];
    s["hasSourceURL"] = json!(true);
    s.as_object_mut().unwrap().remove("embedderName");
    script["addressed"]["sourceEvidence"] = json!([sources[1]]);
    assert_eq!(assess(&e, &script)[1], unmatched());
    assert_eq!(
        command(&e, &script),
        json!({"action":"refuse","reason":"surface.protected"})
    );
    assert_eq!(script_rows(&e, &script), json!([]));
}

#[test]
fn a_receipted_opaque_child_owns_a_sheet_named_by_a_source_url_comment() {
    let e = engine();
    let mut v = opaque("about:blank");
    v["addressed"]["styleSheets"]["h"]["hasSourceURL"] = json!(true);
    assert_eq!(assess(&e, &v)[2], published());
    assert_eq!(sheet_rows(&e, &v).as_array().unwrap().len(), 1);
    let header = json!({"header":{"styleSheetId":"h","frameId":"F","sourceURL":"https://frame.invalid/style.css","origin":"regular","isInline":false,"hasSourceURL":true}});
    assert_eq!(
        event(&e, &v, "CSS.styleSheetAdded", header.clone()),
        json!({"action":"pass"})
    );
    v["addressed"]["opaqueDocuments"]
        .as_object_mut()
        .unwrap()
        .remove("F");
    assert_eq!(assess(&e, &v)[2], unmatched());
    assert_eq!(sheet_rows(&e, &v), json!([]));
    assert_eq!(
        event(&e, &v, "CSS.styleSheetAdded", header),
        json!({"action":"drop"})
    );
}
