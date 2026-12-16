use super::source_evidence_wire::{engine, fixture};
use serde_json::{json, Value};
use slicc_browsers::engine::{DispatchFacts, Engine, MeasuredReply};

const URL: &str = "https://example.test/script.js";

fn addressed(evidence: &[Value]) -> Value {
    let mut a = fixture()["addressed"].clone();
    if !evidence.is_empty() {
        a["sourceEvidence"] = json!(evidence);
    }
    a
}

fn item(index: usize) -> Value {
    fixture()["sources"][index].clone()
}

fn script_use() -> Value {
    item(1)
}

fn script_announcement() -> Value {
    item(0)
}

fn sheet_use() -> Value {
    item(2)
}

fn sheet_announcement() -> Value {
    let mut s = sheet_use();
    s["stage"] = json!("announcement");
    s.as_object_mut().unwrap().remove("through");
    s
}

fn command(e: &Engine, a: &Value) -> Value {
    let f: DispatchFacts = serde_json::from_value(json!({"method":"Debugger.getScriptSource","params":{"scriptId":"s"},"page":fixture()["page"],"addressed":a})).unwrap();
    serde_json::to_value(e.command(&f).unwrap()).unwrap()
}

fn event(e: &Engine, c: &Value, method: &str, params: Value) -> Value {
    let f: DispatchFacts = serde_json::from_value(
        json!({"method":method,"params":params,"page":fixture()["page"],"context":c}),
    )
    .unwrap();
    serde_json::to_value(e.event(&f).unwrap()).unwrap()
}

fn parsed(e: &Engine, c: &Value) -> Value {
    event(
        e,
        c,
        "Debugger.scriptParsed",
        json!({"scriptId":"s","executionContextId":8,"url":URL,"embedderName":URL}),
    )
}

fn sheet_added(e: &Engine, c: &Value) -> Value {
    event(
        e,
        c,
        "CSS.styleSheetAdded",
        json!({"header":{"styleSheetId":"h","frameId":"F","sourceURL":"https://frame.invalid/style.css","origin":"regular","isInline":false}}),
    )
}

fn reply(e: &Engine, a: &Value, method: &str, params: Value, result: Value) -> Value {
    let f: MeasuredReply = serde_json::from_value(json!({"method":method,"params":params,"result":result,"page":fixture()["page"],"observed":{"revision":"r0","mixed":false},"addressed":a})).unwrap();
    serde_json::to_value(e.measured_reply(f).unwrap()).unwrap()
}

fn source(e: &Engine, a: &Value) -> Value {
    reply(
        e,
        a,
        "Debugger.getScriptSource",
        json!({"scriptId":"s"}),
        json!({"scriptSource":"0"}),
    )
}

fn script_rows(e: &Engine, a: &Value) -> Value {
    reply(
        e,
        a,
        "Profiler.takePreciseCoverage",
        json!({}),
        json!({"timestamp":1,"result":[{"scriptId":"s","url":URL,"functions":[]}]}),
    )["result"]["result"]
        .clone()
}

fn sheet_rows(e: &Engine, a: &Value) -> Value {
    reply(
        e,
        a,
        "CSS.takeCoverageDelta",
        json!({}),
        json!({"timestamp":1,"coverage":[{"styleSheetId":"h","startOffset":0,"endOffset":1,"used":true}]}),
    )["result"]["coverage"]
        .clone()
}

fn allowed() -> Value {
    json!({"action":"allow","replyFilter":"publicScriptSource"})
}

fn refused() -> Value {
    json!({"action":"refuse","reason":"surface.protected"})
}

fn unprojectable() -> Value {
    json!({"action":"refuse","reason":"reply.unprojectable"})
}

fn pass() -> Value {
    json!({"action":"pass"})
}

fn drop() -> Value {
    json!({"action":"drop"})
}

#[test]
fn without_an_assessment_a_source_with_no_response_facts_keeps_its_decision() {
    let e = engine();
    for a in [addressed(&[]), {
        let mut a = addressed(&[]);
        a["sourceEvidence"] = json!([]);
        a
    }] {
        assert_eq!(command(&e, &a), refused());
        assert_eq!(source(&e, &a), unprojectable());
        assert_eq!(script_rows(&e, &a), json!([]));
        assert_eq!(sheet_rows(&e, &a), json!([]));
        assert_eq!(parsed(&e, &a), drop());
        assert_eq!(sheet_added(&e, &a), drop());
    }
    let mut a = addressed(&[]);
    a["scripts"]["s"]["redirected"] = json!(false);
    a["styleSheets"]["h"]["redirected"] = json!(false);
    assert_eq!(command(&e, &a), allowed());
    assert_eq!(parsed(&e, &a), pass());
    assert_eq!(sheet_added(&e, &a), pass());
    assert_eq!(sheet_rows(&e, &a).as_array().unwrap().len(), 1);
}

#[test]
fn an_accepted_assessment_stands_in_for_missing_response_facts() {
    let e = engine();
    let a = addressed(&[script_use(), sheet_use()]);
    assert_eq!(command(&e, &a), allowed());
    assert_eq!(source(&e, &a), json!({"result":{"scriptSource":"0"}}));
    assert_eq!(
        script_rows(&e, &a),
        json!([{"scriptId":"s","url":URL,"functions":[]}])
    );
    assert_eq!(
        sheet_rows(&e, &a),
        json!([{"styleSheetId":"h","startOffset":0,"endOffset":1,"used":true}])
    );
    let c = addressed(&[script_announcement(), sheet_announcement()]);
    assert_eq!(parsed(&e, &c), pass());
    assert_eq!(sheet_added(&e, &c), pass());
    let mut watched = script_use();
    let w = json!({"document":watched["captured"]["document"],"observer":"guardian","sequence":"1","originalURL":"https://example.test/#start","navigationSeenBeforeCommit":true,"matchingScriptRequestSeen":false});
    watched["watch"] = json!({"guardianSession":"guardian","captured":w,"current":w});
    let mut a = addressed(&[watched]);
    a["scripts"]["s"]["url"] = json!("https://example.test/");
    a["scripts"]["s"]["embedderName"] = json!("https://example.test/");
    assert_eq!(command(&e, &a), allowed());
}

#[test]
fn every_other_assessment_keeps_the_refusal() {
    let e = engine();
    let mut uses = vec![script_announcement()];
    let mut unissued = script_use();
    unissued["current"]["published"] = Value::Null;
    uses.push(unissued);
    let mut after = script_use();
    after["through"] = json!("0");
    uses.push(after);
    let mut ambiguous = script_use();
    ambiguous["current"]["ambiguous"] = json!(true);
    uses.push(ambiguous);
    let mut moved = script_use();
    moved["captured"]["document"]["loaderId"] = json!("L9");
    uses.push(moved);
    let mut contrary = script_use();
    contrary["adverse"] = json!({"subject":contrary["captured"],"reason":"resource"});
    uses.push(contrary);
    let mut other = script_use();
    other["captured"]["id"] = json!("t");
    other["current"]["subject"]["id"] = json!("t");
    uses.push(other);
    uses.push(json!({"stage":"use"}));
    for v in &uses {
        let a = addressed(std::slice::from_ref(v));
        assert_eq!(command(&e, &a), refused(), "{v}");
        assert_eq!(source(&e, &a), unprojectable(), "{v}");
        assert_eq!(script_rows(&e, &a), json!([]), "{v}");
    }
    let a = addressed(&[script_use(), script_use()]);
    assert_eq!(command(&e, &a), refused());
    let mut a = addressed(&[script_use()]);
    a["scripts"]["s"]["sourceMapURL"] = json!("https://restricted.invalid/map");
    assert_eq!(command(&e, &a), refused());
    let mut a = addressed(&[]);
    a["sourceEvidence"] = json!({"s":script_use()});
    assert_eq!(command(&e, &a), refused());
    let mut wrong = sheet_announcement();
    wrong["adverse"] = json!({"subject":wrong["captured"],"reason":"sourceMap"});
    for v in [script_use(), sheet_use(), wrong] {
        let c = addressed(std::slice::from_ref(&v));
        assert_eq!(parsed(&e, &c), drop(), "{v}");
        assert_eq!(sheet_added(&e, &c), drop(), "{v}");
    }
}

#[test]
fn present_response_facts_and_the_other_checks_still_decide() {
    let e = engine();
    for (key, value) in [
        ("finalURL", json!("https://restricted.invalid/end")),
        ("redirected", json!(true)),
        ("inlineProof", json!({})),
        ("visibility", json!("private")),
        ("documentLocked", json!(true)),
        ("embedderName", json!("https://restricted.invalid/a")),
        ("executionContextId", json!(0)),
    ] {
        let mut a = addressed(&[script_use()]);
        a["scripts"]["s"][key] = value;
        assert_eq!(command(&e, &a), refused(), "{key}");
        assert_eq!(script_rows(&e, &a), json!([]), "{key}");
    }
    for (key, value) in [
        (
            "finalURL",
            json!("chrome-extension://abcdefghijklmnopabcdefghijklmnop/end.css"),
        ),
        ("redirected", json!("true")),
        ("hasSourceURL", json!("true")),
        ("visibility", json!("private")),
    ] {
        let mut a = addressed(&[sheet_use()]);
        a["styleSheets"]["h"][key] = value;
        assert_eq!(sheet_rows(&e, &a), json!([]), "{key}");
    }
    let mut a = addressed(&[script_use()]);
    a["documentLocked"] = json!(true);
    assert_eq!(command(&e, &a), refused());
    let c = addressed(&[script_announcement()]);
    assert_eq!(
        event(
            &e,
            &c,
            "Debugger.scriptParsed",
            json!({"scriptId":"s","executionContextId":8,"url":"https://example.test/other.js","embedderName":URL}),
        ),
        drop()
    );
}

#[test]
fn a_script_named_only_by_its_display_url_needs_an_accepted_assessment() {
    let e = engine();
    let unnamed = |evidence: &[Value]| {
        let mut a = addressed(evidence);
        a["scripts"]["s"]
            .as_object_mut()
            .unwrap()
            .remove("embedderName");
        a
    };
    let unannounced = |c: &Value| {
        event(
            &e,
            c,
            "Debugger.scriptParsed",
            json!({"scriptId":"s","executionContextId":8,"url":URL}),
        )
    };
    assert_eq!(command(&e, &unnamed(&[])), refused());
    assert_eq!(unannounced(&unnamed(&[])), drop());
    let a = unnamed(&[script_use()]);
    assert_eq!(command(&e, &a), allowed());
    assert_eq!(
        script_rows(&e, &a),
        json!([{"scriptId":"s","url":URL,"functions":[]}])
    );
    assert_eq!(unannounced(&unnamed(&[script_announcement()])), pass());
    let mut unissued = script_use();
    unissued["current"]["published"] = Value::Null;
    assert_eq!(command(&e, &unnamed(&[unissued])), refused());
    for (key, value) in [
        ("finalURL", json!(URL)),
        ("redirected", json!(false)),
        ("inlineProof", json!({})),
        ("hasSourceURL", json!(true)),
        ("hasSourceURL", json!("x")),
        ("url", json!("https://restricted.invalid/a")),
        ("url", json!("not a URL")),
    ] {
        let mut a = unnamed(&[script_use()]);
        a["scripts"]["s"][key] = value;
        assert_eq!(command(&e, &a), refused(), "{key}");
    }
    let mut a = addressed(&[script_use()]);
    a["scripts"]["s"]["embedderName"] = json!(1);
    assert_eq!(command(&e, &a), refused());
    let mut a = addressed(&[]);
    a["scripts"]["s"]["embedderName"] = json!("");
    assert_eq!(command(&e, &a), allowed());
    a["scripts"]["s"].as_object_mut().unwrap().remove("url");
    assert_eq!(command(&e, &a), allowed());
}

#[test]
fn each_coverage_row_uses_its_own_assessment_and_duplicates_still_refuse() {
    let e = engine();
    let mut a = addressed(&[]);
    let mut items = vec![];
    let mut rows = vec![];
    for n in 0..300 {
        let id = format!("s{n}");
        a["scripts"][id.as_str()] = a["scripts"]["s"].clone();
        let mut item = script_use();
        item["captured"]["id"] = json!(id);
        item["current"]["subject"]["id"] = json!(id);
        if n % 3 == 0 {
            items.push(item.clone());
        }
        if n % 5 != 4 {
            items.push(item);
        }
        rows.push(json!({"scriptId":id,"url":URL,"functions":[]}));
    }
    let mut sheet = sheet_use();
    sheet["captured"]["id"] = json!("s1");
    sheet["current"]["subject"]["id"] = json!("s1");
    items.push(sheet.clone());
    items.push(sheet);
    a["sourceEvidence"] = json!(items);
    let kept: Vec<_> = reply(
        &e,
        &a,
        "Profiler.takePreciseCoverage",
        json!({}),
        json!({"timestamp":1,"result":rows}),
    )["result"]["result"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["scriptId"].as_str().unwrap().to_owned())
        .collect();
    let expected: Vec<_> = (0..300)
        .filter(|n| (n % 3 == 0) != (n % 5 != 4))
        .map(|n| format!("s{n}"))
        .collect();
    assert_eq!(kept, expected);
    for n in [1, 3, 4, 9] {
        let mut one = a.clone();
        one["sourceEvidence"] = json!(a["sourceEvidence"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|i| i["current"]["subject"]["id"] == format!("s{n}").as_str())
            .collect::<Vec<_>>());
        let f: DispatchFacts = serde_json::from_value(json!({"method":"Debugger.getScriptSource","params":{"scriptId":format!("s{n}")},"page":fixture()["page"],"addressed":one})).unwrap();
        let decision = serde_json::to_value(e.command(&f).unwrap()).unwrap();
        assert_eq!(
            decision == allowed(),
            expected.contains(&format!("s{n}")),
            "s{n}"
        );
    }
}
