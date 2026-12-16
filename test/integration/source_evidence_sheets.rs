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
    assert_eq!(
        event == json!({"action":"pass"}),
        delta == 1,
        "{event} {delta}"
    );
    delta == 1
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
