use super::{run, Engine};
use serde_json::json;

#[test]
fn source_assessment_dispatch_is_non_authorizing_and_preserves_the_strict_decision() {
    let engine = Engine::embedded().unwrap();
    let row: serde_json::Value =
        serde_json::from_str(include_str!("testdata/source-evidence.json")).unwrap();
    let f = &row["facts"];
    let strict = json!({"op":"command","method":"Debugger.getScriptSource","params":{"scriptId":"js1"},"page":f["page"],"addressed":f["addressed"]});
    let prior = run(engine, strict.clone()).unwrap();
    assert_eq!(prior["action"], "refuse");
    assert_eq!(
        run(engine, json!({"op":"sourceEvidence","facts":f})).unwrap(),
        row["expected"]
    );
    assert_eq!(run(engine, strict).unwrap(), prior);
    assert!(run(
        engine,
        json!({"op":"sourceEvidence","facts":f,"allow":true})
    )
    .is_err());
    assert!(run(engine, json!({"op":"sourceEvidence"})).is_err());
}

#[test]
fn pure_sealed_projection_never_authorizes_delivery() {
    let engine = Engine::embedded().unwrap();
    let project = |method| {
        run(engine, json!({"op":"projectSealedPayload","method":method,"params":{"requestId":"q","payload":"fixture"}})).unwrap()
    };
    assert_eq!(
        project("Network.dataReceived"),
        json!({"action":"rewrite","params":{"requestId":"q"}})
    );
    assert_eq!(project("Runtime.bindingCalled"), json!({"action":"drop"}));
}
