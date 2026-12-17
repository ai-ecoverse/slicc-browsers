use super::source_evidence_wire::{engine, fixture};
use serde_json::{json, Value};
use slicc_browsers::engine::{DispatchFacts, Engine, MeasuredReply, SourceEvidenceFacts};

const VAULT: &str = "https://vault.sliccy.ai/theme.css";
const SEVEN: &str = "https://seven.sliccy.ai/theme.css";
const EXTRA: &str = "https://restricted.invalid/theme.css";
const ORDINARY: &str = "https://frame.invalid/style.css";
const EXTENSION: &str = "chrome-extension://abcdefghijklmnopabcdefghijklmnop/theme.css";

fn with_sheet(fields: &[(&str, Value)], evidence: bool) -> Value {
    let mut v = fixture();
    let sheet = &mut v["addressed"]["styleSheets"]["h"];
    for (key, value) in fields {
        sheet[*key] = value.clone();
    }
    if evidence {
        let sources = v["sources"].clone();
        v["addressed"]["sourceEvidence"] = json!([sources[2]]);
    }
    v
}

fn assessed(e: &Engine, v: &Value) -> Value {
    let f: SourceEvidenceFacts = serde_json::from_value(
        json!({"page":v["page"],"addressed":v["addressed"],"sources":v["sources"]}),
    )
    .unwrap();
    serde_json::to_value(e.source_evidence(&f).unwrap()).unwrap()[2].clone()
}

fn added(e: &Engine, v: &Value) -> Value {
    let r = &v["addressed"]["styleSheets"]["h"];
    let mut header = json!({"styleSheetId":"h","frameId":r["frameId"]});
    for key in ["sourceURL", "origin", "isInline", "hasSourceURL"] {
        if let Some(value) = r.get(key) {
            header[key] = value.clone();
        }
    }
    let mut context = v["addressed"].clone();
    if let Some(items) = context["sourceEvidence"].as_array_mut() {
        for item in items {
            item["stage"] = json!("announcement");
            item.as_object_mut().unwrap().remove("through");
        }
    }
    let f: DispatchFacts = serde_json::from_value(json!({"method":"CSS.styleSheetAdded","params":{"header":header},"page":v["page"],"context":context})).unwrap();
    serde_json::to_value(e.event(&f).unwrap()).unwrap()
}

fn kept(e: &Engine, v: &Value, method: &str, list: &str) -> usize {
    let f: MeasuredReply = serde_json::from_value(json!({"method":method,"params":{},"result":{"timestamp":1,list:[{"styleSheetId":"h","startOffset":0,"endOffset":1,"used":true}]},"page":v["page"],"observed":{"revision":"r0","mixed":false},"addressed":v["addressed"]})).unwrap();
    serde_json::to_value(e.measured_reply(f).unwrap()).unwrap()["result"][list]
        .as_array()
        .map_or(0, Vec::len)
}

fn shown(e: &Engine, v: &Value) -> bool {
    let delta = kept(e, v, "CSS.takeCoverageDelta", "coverage");
    let rules = kept(e, v, "CSS.stopRuleUsageTracking", "ruleUsage");
    let event = added(e, v);
    assert_eq!(delta, rules, "{v}");
    let visible = match event["action"].as_str() {
        Some("pass") => true,
        Some("rewrite") => {
            origins_only(&event["params"]["header"]);
            true
        }
        _ => false,
    };
    assert_eq!(visible, delta == 1, "{event} {delta}");
    delta == 1
}

fn origins_only(header: &Value) {
    assert_eq!(header["styleSheetId"], "h", "{header}");
    for (key, value) in header.as_object().unwrap() {
        let Some(text) = value.as_str() else {
            continue;
        };
        if !key.to_ascii_lowercase().ends_with("url") {
            continue;
        }
        if key == "sourceMapURL" {
            assert_eq!(text, "", "{header}");
        } else if !text.is_empty() {
            let origin = url::Url::parse(text)
                .unwrap()
                .origin()
                .ascii_serialization();
            assert_eq!(text, origin, "{header}");
        }
    }
}

fn published() -> Value {
    json!({"record":"published","observation":{"kind":"unattributed"}})
}

fn contrary(reason: &str) -> Value {
    json!({"record":"published","observation":{"kind":"contrary","reason":reason}})
}

fn unmatched() -> Value {
    json!({"record":"unmatched","observation":{"kind":"unmatched"}})
}

fn protected_cases() -> Vec<Vec<(&'static str, Value)>> {
    let mut cases = vec![];
    for own in [VAULT, SEVEN, EXTRA] {
        cases.push(vec![
            ("sourceURL", json!(own)),
            ("redirected", json!(false)),
        ]);
        cases.push(vec![("sourceURL", json!(own)), ("redirected", json!(true))]);
        cases.push(vec![
            ("sourceURL", json!(own)),
            ("redirected", json!(true)),
            ("finalURL", json!(VAULT)),
        ]);
        cases.push(vec![
            ("sourceURL", json!(ORDINARY)),
            ("redirected", json!(true)),
            ("finalURL", json!(own)),
        ]);
        cases.push(vec![
            ("sourceURL", json!(ORDINARY)),
            ("finalURL", json!(own)),
        ]);
        cases.push(vec![
            ("sourceURL", json!("https://example.test/src/theme.css")),
            ("hasSourceURL", json!(true)),
            ("finalURL", json!(own)),
        ]);
    }
    cases.push(vec![
        ("sourceURL", json!(ORDINARY)),
        ("redirected", json!(true)),
    ]);
    cases.push(vec![(
        "sourceURL",
        json!("blob:https://vault.sliccy.ai/9876"),
    )]);
    cases.push(vec![(
        "sourceURL",
        json!("blob:https://restricted.invalid/9876"),
    )]);
    cases.push(vec![
        ("sourceURL", json!(VAULT)),
        ("origin", json!("injected")),
        ("redirected", json!(true)),
    ]);
    cases.push(vec![
        ("sourceURL", json!(VAULT)),
        ("origin", json!("inspector")),
        ("redirected", json!(false)),
    ]);
    cases
}

#[test]
fn a_style_sheet_from_a_protected_origin_is_shown_like_any_other_sheet() {
    let e = engine();
    for case in protected_cases() {
        let v = with_sheet(&case, false);
        assert!(shown(&e, &v), "{case:?}");
        let v = with_sheet(&case, true);
        assert!(shown(&e, &v), "{case:?}");
        assert_eq!(assessed(&e, &v), published(), "{case:?}");
    }
}

#[test]
fn an_assessment_alone_shows_a_sheet_from_a_protected_origin() {
    let e = engine();
    for own in [VAULT, SEVEN, EXTRA] {
        let bare = with_sheet(&[("sourceURL", json!(own))], false);
        assert!(!shown(&e, &bare), "{own}");
        for map in ["theme.css.map", "https://vault.sliccy.ai/theme.css.map"] {
            let v = with_sheet(
                &[("sourceURL", json!(own)), ("sourceMapURL", json!(map))],
                true,
            );
            assert_eq!(assessed(&e, &v), published(), "{own} {map}");
            assert!(shown(&e, &v), "{own} {map}");
        }
        let v = with_sheet(&[("sourceURL", json!(own))], true);
        assert!(shown(&e, &v), "{own}");
        let mut marked = v.clone();
        let mark = json!({"subject":marked["sources"][2]["captured"],"reason":"resource"});
        marked["sources"][2]["adverse"] = mark.clone();
        marked["addressed"]["sourceEvidence"][0]["adverse"] = mark;
        assert_eq!(assessed(&e, &marked), contrary("resource"), "{own}");
        assert!(!shown(&e, &marked), "{own}");
    }
}

#[test]
fn a_protected_scheme_or_unparseable_url_still_withholds_a_sheet() {
    let e = engine();
    let blob = "blob:chrome-extension://abcdefghijklmnopabcdefghijklmnop/9876";
    for (fields, mark) in [
        (
            vec![
                ("sourceURL", json!(EXTENSION)),
                ("redirected", json!(false)),
            ],
            Some("resource"),
        ),
        (
            vec![
                ("sourceURL", json!(VAULT)),
                ("redirected", json!(true)),
                ("finalURL", json!(EXTENSION)),
            ],
            Some("resource"),
        ),
        (
            vec![
                ("sourceURL", json!("https://example.test/src/theme.css")),
                ("hasSourceURL", json!(true)),
                ("finalURL", json!(EXTENSION)),
            ],
            Some("resource"),
        ),
        (vec![("sourceURL", json!(blob))], Some("resource")),
        (
            vec![
                ("sourceURL", json!("chrome://resources/theme.css")),
                ("redirected", json!(false)),
            ],
            Some("resource"),
        ),
        (
            vec![
                ("sourceURL", json!("file:///styles/theme.css")),
                ("redirected", json!(false)),
            ],
            Some("resource"),
        ),
        (
            vec![
                ("sourceURL", json!(VAULT)),
                ("redirected", json!(true)),
                ("finalURL", json!("not a URL")),
            ],
            Some("resource"),
        ),
        (
            vec![
                ("sourceURL", json!(VAULT)),
                ("sourceMapURL", json!(EXTENSION)),
            ],
            Some("sourceMap"),
        ),
        (
            vec![("sourceURL", json!(VAULT)), ("redirected", json!("true"))],
            None,
        ),
    ] {
        assert!(!shown(&e, &with_sheet(&fields, false)), "{fields:?}");
        let v = with_sheet(&fields, true);
        assert_eq!(
            assessed(&e, &v),
            mark.map_or_else(unmatched, contrary),
            "{fields:?}"
        );
        assert!(!shown(&e, &v), "{fields:?}");
    }
}

#[test]
fn a_protected_owner_a_locked_document_and_protected_scripts_keep_their_refusals() {
    let e = engine();
    let case = [("sourceURL", json!(VAULT)), ("redirected", json!(false))];
    for evidence in [false, true] {
        let v = with_sheet(&case, evidence);
        assert!(shown(&e, &v));
        for origin in ["https://vault.sliccy.ai", "https://restricted.invalid"] {
            let mut owner = v.clone();
            owner["page"]["frames"][1]["url"] = json!(format!("{origin}/"));
            owner["page"]["frames"][1]["securityOrigin"] = json!(origin);
            assert!(!shown(&e, &owner), "{origin}");
            assert_eq!(assessed(&e, &owner), unmatched(), "{origin}");
        }
        let mut locked = v.clone();
        locked["addressed"]["documentLocked"] = json!(true);
        assert!(!shown(&e, &locked));
        assert_eq!(assessed(&e, &locked), unmatched());
        for (key, value) in [
            ("documentLocked", json!(true)),
            ("visibility", json!("private")),
            ("loaderId", json!("L9")),
        ] {
            let mut c = v.clone();
            c["addressed"]["styleSheets"]["h"][key] = value;
            assert!(!shown(&e, &c), "{key}");
            assert_eq!(assessed(&e, &c), unmatched(), "{key}");
        }
    }
    let script = "https://vault.sliccy.ai/app.js";
    for (fields, allowed) in [
        (vec![("redirected", json!(false))], true),
        (
            vec![
                ("url", json!(script)),
                ("embedderName", json!(script)),
                ("redirected", json!(false)),
            ],
            false,
        ),
        (
            vec![("redirected", json!(true)), ("finalURL", json!(script))],
            false,
        ),
        (vec![("redirected", json!(true))], false),
    ] {
        let mut v = fixture();
        for (key, value) in &fields {
            v["addressed"]["scripts"]["s"][*key] = value.clone();
        }
        let f: DispatchFacts = serde_json::from_value(json!({"method":"Debugger.getScriptSource","params":{"scriptId":"s"},"page":v["page"],"addressed":v["addressed"]})).unwrap();
        let want = if allowed {
            json!({"action":"allow","replyFilter":"publicScriptSource"})
        } else {
            json!({"action":"refuse","reason":"surface.protected"})
        };
        assert_eq!(
            serde_json::to_value(e.command(&f).unwrap()).unwrap(),
            want,
            "{fields:?}"
        );
    }
    let mut v = fixture();
    v["addressed"]["scripts"]["s"]["embedderName"] = json!(script);
    let f: SourceEvidenceFacts = serde_json::from_value(
        json!({"page":v["page"],"addressed":v["addressed"],"sources":v["sources"]}),
    )
    .unwrap();
    assert_eq!(
        serde_json::to_value(e.source_evidence(&f).unwrap()).unwrap()[1],
        contrary("resource")
    );
}

fn header_of(e: &Engine, v: &Value) -> Value {
    let event = added(e, v);
    match event["action"].as_str() {
        Some("rewrite") => event["params"]["header"].clone(),
        Some("pass") => json!(null),
        _ => panic!("{event}"),
    }
}

#[test]
fn a_sheet_shown_for_a_protected_origin_reports_only_origins() {
    let e = engine();
    for case in protected_cases() {
        for evidence in [false, true] {
            let v = with_sheet(&case, evidence);
            let header = header_of(&e, &v);
            let own = v["addressed"]["styleSheets"]["h"]["sourceURL"]
                .as_str()
                .unwrap();
            let origin = e.url_class(own).origin.unwrap_or_default();
            assert_eq!(header["sourceURL"], json!(origin), "{case:?}");
            assert!(
                !origin.is_empty() && !origin[8..].contains(['/', '?', '#']),
                "{case:?}"
            );
            assert!(shown(&e, &v), "{case:?}");
        }
    }
    for (fields, origin) in [
        (
            vec![
                ("sourceURL", json!("https://example.test/hop?to=https%3A%2F%2Frestricted.invalid%2Fnext%3Fk%3DK1")),
                ("finalURL", json!("https://restricted.invalid/next?k=K1#F1")),
            ],
            "https://example.test",
        ),
        (
            vec![
                ("sourceURL", json!("https://restricted.invalid/next?k=K1#F1")),
                ("redirected", json!(true)),
                ("finalURL", json!("https://restricted.invalid/next?k=K1#F1")),
                ("sourceMapURL", json!("theme.css.map?k=K1")),
            ],
            "https://restricted.invalid",
        ),
        (
            vec![
                ("sourceURL", json!("https://frame.invalid/style.css?k=K1")),
                ("redirected", json!(false)),
                ("sourceMapURL", json!("//restricted.invalid/theme.css.map?k=K1")),
            ],
            "https://frame.invalid",
        ),
        (
            vec![
                ("sourceURL", json!("https://frame.invalid/style.css?k=K1")),
                ("redirected", json!(true)),
            ],
            "https://frame.invalid",
        ),
        (
            vec![
                ("sourceURL", json!("blob:https://restricted.invalid/9876#F1")),
                ("sourceMapURL", json!("data:application/json,%7B%22sources%22%3A%5B%22https%3A%2F%2Frestricted.invalid%2Fnext%3Fk%3DK1%22%5D%7D")),
            ],
            "https://restricted.invalid",
        ),
        (
            vec![
                ("sourceURL", json!("src/theme.css?k=K1")),
                ("hasSourceURL", json!(true)),
                ("finalURL", json!("https://restricted.invalid/next?k=K1")),
            ],
            "",
        ),
    ] {
        for evidence in [false, true] {
            let v = with_sheet(&fields, evidence);
            assert!(shown(&e, &v), "{fields:?}");
            assert_eq!(header_of(&e, &v)["sourceURL"], json!(origin), "{fields:?}");
            for (method, list) in [
                ("CSS.takeCoverageDelta", "coverage"),
                ("CSS.stopRuleUsageTracking", "ruleUsage"),
            ] {
                assert_eq!(kept(&e, &v, method, list), 1, "{fields:?} {method}");
            }
        }
    }
}

#[test]
fn an_ordinary_sheet_keeps_every_byte_of_its_header() {
    let e = engine();
    for fields in [
        vec![("redirected", json!(false))],
        vec![
            ("redirected", json!(true)),
            ("finalURL", json!("https://frame.invalid/next/style.css?k=K1")),
        ],
        vec![
            ("sourceURL", json!("https://frame.invalid/style.css?next=https%3A%2F%2Frestricted.invalid%2Fnext%3Fk%3DK1")),
            ("redirected", json!(false)),
        ],
        vec![
            ("sourceURL", json!("https://restricted.invalid%2F@frame.invalid/style.css?k=K1")),
            ("redirected", json!(false)),
        ],
        vec![
            ("sourceURL", json!("https://frame.invalid/src/style.css?k=K1")),
            ("hasSourceURL", json!(true)),
            ("redirected", json!(true)),
        ],
        vec![
            ("redirected", json!(false)),
            ("sourceMapURL", json!("style.css.map?k=K1")),
        ],
        vec![
            ("redirected", json!(false)),
            ("sourceMapURL", json!("data:application/json,%7B%7D")),
        ],
    ] {
        for evidence in [false, true] {
            let v = with_sheet(&fields, evidence);
            assert_eq!(added(&e, &v), json!({"action":"pass"}), "{fields:?}");
            assert!(shown(&e, &v), "{fields:?}");
        }
    }
}

#[test]
fn media_and_source_map_urls_in_css_replies_keep_only_origins() {
    let e = engine();
    let v = with_sheet(
        &[
            ("sourceURL", json!("https://frame.invalid/style.css?k=K1")),
            ("finalURL", json!("https://restricted.invalid/next?k=K1#F1")),
        ],
        false,
    );
    let reply = |method: &str, params: Value, result: Value| {
        let f: MeasuredReply = serde_json::from_value(json!({"method":method,"params":params,"result":result,"page":v["page"],"observed":{"revision":"r0","mixed":false},"addressed":v["addressed"]})).unwrap();
        serde_json::to_value(e.measured_reply(f).unwrap()).unwrap()
    };
    let media = |url: &str, id: Value| json!({"text":"screen","source":"linkedSheet","sourceURL":url,"styleSheetId":id});
    let got = reply(
        "CSS.getMediaQueries",
        json!({}),
        json!({"medias":[
            media("https://restricted.invalid/next?k=K1#F1", json!("other")),
            media("//restricted.invalid/next?k=K1", json!("other")),
            media("https://frame.invalid/style.css?k=K1", json!("h")),
            media("https://frame.invalid/style.css?k=K1", json!("other")),
        ]}),
    );
    assert_eq!(
        got,
        json!({"result":{"medias":[
            media("https://restricted.invalid", json!("other")),
            media("https://restricted.invalid", json!("other")),
            media("https://frame.invalid", json!("h")),
            media("https://frame.invalid/style.css?k=K1", json!("other")),
        ]}})
    );
    assert_eq!(
        reply(
            "CSS.setStyleSheetText",
            json!({"styleSheetId":"h","text":"body{}"}),
            json!({"sourceMapURL":"style.css.map?k=K1"})
        ),
        json!({"result":{"sourceMapURL":""}})
    );
    let text = json!({"text":"body{}\n/*# sourceMappingURL=//restricted.invalid/next?k=K1 */"});
    assert_eq!(
        reply(
            "CSS.getStyleSheetText",
            json!({"styleSheetId":"h"}),
            text.clone()
        ),
        json!({ "result": text })
    );
}
