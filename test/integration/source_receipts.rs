use serde_json::{json, Value};
use slicc_browsers::engine::Engine;

fn vectors() -> Value {
    serde_json::from_str(slicc_browsers::ENGINE_VECTORS).unwrap()
}

fn decide(e: &Engine, v: &Value, row: &Value, edit: impl Fn(&mut Value, &Value)) -> Value {
    let mut facts = row.clone();
    facts["page"] = v["pages"][row["page"].as_str().unwrap()].clone();
    for k in ["addressed", "context"] {
        if let Some(name) = row[k].as_str() {
            facts[k] = v["proofs"][name].clone();
            let page = facts["page"].clone();
            edit(&mut facts[k], &page);
        }
    }
    match row["op"].as_str().unwrap() {
        "reply" => json!(e
            .project_reply(serde_json::from_value(facts).unwrap())
            .unwrap()),
        "command" => json!(e.command(&serde_json::from_value(facts).unwrap()).unwrap()),
        _ => json!(e.event(&serde_json::from_value(facts).unwrap()).unwrap()),
    }
}

fn source_rows(v: &Value) -> impl Iterator<Item = &Value> {
    v["rows"].as_array().unwrap().iter().filter(|r| {
        let id = r["id"].as_str().unwrap();
        matches!(r["op"].as_str(), Some("reply" | "event" | "command"))
            && (id.starts_with("owned-blank.") || id.starts_with("opaque-"))
    })
}

fn receipts_for_every_frame(proof: &mut Value, page: &Value) {
    let Some(session) = proof["sessionId"].as_str().map(str::to_owned) else {
        return;
    };
    let revision = proof["revision"].clone();
    for f in page["frames"].as_array().into_iter().flatten() {
        let (Some(id), Some(loader)) = (f["id"].as_str(), f["loaderId"].as_str()) else {
            continue;
        };
        let receipt =
            json!({"sessionId":session,"revision":revision,"frameId":id,"loaderId":loader});
        if proof.get("ownedBlank").is_none() && f.get("parentId").is_none() {
            proof["ownedBlank"] = receipt.clone();
        }
        proof["opaqueDocuments"][id] = receipt;
    }
}

#[test]
fn receipts_change_no_decision_outside_opaque_source_documents() {
    let e = Engine::embedded().unwrap();
    let v = vectors();
    let mut checked = 0;
    for row in v["rows"].as_array().unwrap() {
        let id = row["id"].as_str().unwrap();
        if !matches!(row["op"].as_str(), Some("reply" | "event" | "command"))
            || id.starts_with("owned-blank.")
            || id.starts_with("opaque-")
            || row["addressed"].is_null() && row["context"].is_null()
        {
            continue;
        }
        let plain = decide(e, &v, row, |_, _| {});
        assert_eq!(decide(e, &v, row, receipts_for_every_frame), plain, "{id}");
        checked += 1;
    }
    assert!(checked > 1000, "{checked}");
}

#[test]
fn every_source_receipt_row_has_a_control_without_receipts() {
    let e = Engine::embedded().unwrap();
    let v = vectors();
    let strip = |proof: &mut Value, _: &Value| {
        if let Some(map) = proof.as_object_mut() {
            map.remove("opaqueDocuments");
            map.remove("ownedBlank");
        }
    };
    let mut granted = 0;
    for row in source_rows(&v) {
        let id = row["id"].as_str().unwrap();
        let bare = decide(e, &v, row, strip);
        let withheld = match row["op"].as_str().unwrap() {
            "event" => json!({"action":"drop"}),
            "command" => json!({"action":"refuse","reason":"surface.protected"}),
            _ => bare.clone(),
        };
        if row["op"] != "reply" {
            assert_eq!(bare, withheld, "{id}");
        }
        if bare != row["expect"] {
            granted += 1;
            if row["op"] == "reply" {
                let kept = |d: &Value| {
                    let r = &d["result"];
                    ["result", "ruleUsage", "coverage"]
                        .iter()
                        .find_map(|k| r[*k].as_array().map(Vec::len))
                };
                assert!(
                    bare == json!({"action":"refuse","reason":"reply.unprojectable"})
                        || kept(&bare) < kept(&row["expect"]),
                    "{id}: {bare}"
                );
            }
        }
    }
    assert_eq!(granted, 39);
}

#[test]
fn a_receipt_binds_its_own_session_revision_frame_and_loader() {
    let e = Engine::embedded().unwrap();
    let v = vectors();
    let rows: Vec<_> = source_rows(&v)
        .filter(|r| r["expect"] != json!({"action":"drop"}) && r["op"] != "reply")
        .filter(|r| r["expect"]["action"] != "refuse")
        .collect();
    assert!(rows.len() >= 15, "{}", rows.len());
    for row in rows {
        let id = row["id"].as_str().unwrap();
        for (key, value) in [
            ("sessionId", json!("other")),
            ("revision", json!("r0")),
            ("frameId", json!("elsewhere")),
            ("loaderId", json!("L0")),
        ] {
            let got = decide(e, &v, row, |proof, _| {
                if let Some(receipt) = proof.get_mut("ownedBlank") {
                    receipt[key] = value.clone();
                }
                if let Some(receipts) = proof
                    .get_mut("opaqueDocuments")
                    .and_then(Value::as_object_mut)
                {
                    for receipt in receipts.values_mut() {
                        receipt[key] = value.clone();
                    }
                }
            });
            assert_ne!(got, row["expect"], "{id} {key}");
        }
    }
}
