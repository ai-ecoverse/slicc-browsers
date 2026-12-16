use super::dispatch::{text, Proof};
use super::Engine;
use serde_json::Value;
use url::Url;

fn url_field(key: &str) -> bool {
    key.to_ascii_lowercase().ends_with("url")
}

impl Engine {
    fn protected_reference(&self, value: &str) -> bool {
        Url::parse("https://ordinary.invalid/")
            .and_then(|base| base.join(value))
            .ok()
            .is_none_or(|u| self.url(u.as_str()))
    }

    fn cut_fields(&self, object: &mut serde_json::Map<String, Value>, all: bool) {
        for (key, value) in object.iter_mut() {
            let Some(text) = value.as_str() else {
                continue;
            };
            if !url_field(key) || !(all || self.protected_reference(text)) {
                continue;
            }
            *value = Value::String(if key == "sourceMapURL" {
                String::new()
            } else {
                self.url_class(text).origin.unwrap_or_default()
            });
        }
    }
}

impl Proof<'_, '_> {
    pub(super) fn sheet_cut(&self, receipt: &Value, header: &Value) -> bool {
        let engine = self.engine;
        [text(receipt, "sourceURL"), text(receipt, "finalURL")]
            .into_iter()
            .flatten()
            .any(|u| Url::parse(u).is_ok() && engine.url(u))
            || (receipt.get("finalURL").is_none()
                && receipt["redirected"] == true
                && receipt["isInline"] != true
                && receipt.get("hasSourceURL").is_none_or(|v| v == false))
            || [text(header, "sourceMapURL"), text(receipt, "sourceMapURL")]
                .into_iter()
                .flatten()
                .any(|m| engine.protected_reference(m))
    }

    pub(super) fn sheet_event(&self, p: &Value) -> Option<Value> {
        let header = &p["header"];
        if !self.sheet_cut(
            &self.facts["styleSheets"][text(header, "styleSheetId")?],
            header,
        ) {
            return None;
        }
        let mut out = p.clone();
        self.engine
            .cut_fields(out.get_mut("header")?.as_object_mut()?, true);
        (out != *p).then_some(out)
    }

    pub(super) fn sheet_reply(&self, params: &Value, result: &Value) -> Option<Value> {
        let mut out = result.clone();
        let mut todo = vec![(&mut out, text(params, "styleSheetId").map(str::to_owned), 0)];
        while let Some((node, inherited, depth)) = todo.pop() {
            if depth > 64 {
                return None;
            }
            match node {
                Value::Array(items) => {
                    todo.extend(items.iter_mut().map(|v| (v, inherited.clone(), depth + 1)));
                }
                Value::Object(map) => {
                    let id = map
                        .get("styleSheetId")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                        .or(inherited);
                    let cut = id.as_deref().is_some_and(|id| {
                        let receipt = &self.facts["styleSheets"][id];
                        self.sheet_cut(receipt, receipt)
                    });
                    self.engine.cut_fields(map, cut);
                    todo.extend(map.values_mut().map(|v| (v, id.clone(), depth + 1)));
                }
                _ => (),
            }
        }
        Some(out)
    }
}
