use super::{run, Engine};
use serde_json::json;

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
