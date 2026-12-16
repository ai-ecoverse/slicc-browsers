use super::{Engine, Event};
use serde_json::Value;

const SCHEMES: [&str; 4] = ["https://", "http://", "wss://", "ws://"];

fn delimiter(c: char) -> bool {
    c.is_whitespace() || matches!(c, '<' | '>' | '"' | '\'' | '\\')
}

fn references(name: &str, value: &str) -> Vec<(usize, usize)> {
    match name.to_ascii_lowercase().as_str() {
        "location" | "content-location" => vec![(0, value.len())],
        "link" => value
            .match_indices('<')
            .filter_map(|(s, _)| Some((s + 1, s + 1 + value[s + 1..].find('>')?)))
            .collect(),
        "refresh" => value
            .to_ascii_lowercase()
            .find("url=")
            .map(|s| {
                let rest = &value[s + 4..];
                let start = s + 4 + rest.len() - rest.trim_start_matches(['\'', '"']).len();
                (
                    start,
                    start + value[start..].trim_end_matches(['\'', '"']).len(),
                )
            })
            .into_iter()
            .collect(),
        _ => Vec::new(),
    }
}

impl Engine {
    fn cut_text(&self, text: &str) -> Option<String> {
        let lower = text.to_ascii_lowercase();
        let mut out = String::new();
        let (mut last, mut at) = (0, 0);
        while let Some(start) = SCHEMES
            .iter()
            .filter_map(|s| lower[at..].find(s))
            .min()
            .map(|offset| at + offset)
        {
            let end = text[start..]
                .find(delimiter)
                .map_or(text.len(), |e| start + e);
            let stop = start + text[start..end].trim_end_matches([')', ';', ',']).len();
            let url = &text[start..stop];
            if self.url_read_only(url) {
                out.push_str(&text[last..start]);
                out.push_str(&self.url_class(url).origin.unwrap_or_default());
                last = stop;
            }
            at = end;
        }
        (last > 0).then(|| out + &text[last..])
    }

    fn cut_object(&self, map: &mut serde_json::Map<String, Value>) {
        let own = map
            .get("url")
            .and_then(Value::as_str)
            .filter(|u| self.url_read_only(u))
            .map(str::to_owned);
        let base = own.as_deref().and_then(|u| url::Url::parse(u).ok());
        if let (Some(base), Some(Value::Object(headers))) = (base, map.get_mut("headers")) {
            for (name, value) in headers.iter_mut() {
                let Value::String(text) = value else {
                    continue;
                };
                for (start, end) in references(name, text).into_iter().rev() {
                    if let Some(target) = base
                        .join(&text[start..end])
                        .ok()
                        .filter(|u| self.url_read_only(u.as_str()))
                    {
                        let origin = self.url_class(target.as_str()).origin;
                        text.replace_range(start..end, &origin.unwrap_or_default());
                    }
                }
            }
        }
        let authority = map.get(":authority").and_then(Value::as_str).map(|host| {
            let scheme = map
                .get(":scheme")
                .and_then(Value::as_str)
                .unwrap_or("https");
            format!("{scheme}://{host}/")
        });
        let hop = authority.is_some_and(|u| self.url_read_only(&u));
        for (key, value) in map.iter_mut() {
            match value {
                Value::String(text) if own.is_some() && key == "urlFragment" => text.clear(),
                Value::String(text) if hop && key == ":path" => *text = "/".into(),
                Value::String(text) => {
                    if let Some(cut) = self.cut_text(text) {
                        *text = cut;
                    }
                }
                _ => (),
            }
        }
    }

    pub(super) fn network_event(&self, method: &str, params: &Value) -> Option<Event> {
        if !method.starts_with("Network.") && !method.starts_with("Fetch.") {
            return None;
        }
        let mut out = params.clone();
        let mut todo = vec![(&mut out, 0)];
        while let Some((node, depth)) = todo.pop() {
            match node {
                Value::Object(map) if depth < 64 => {
                    self.cut_object(map);
                    todo.extend(map.values_mut().map(|v| (v, depth + 1)));
                }
                Value::Array(items) if depth < 64 => {
                    for item in items.iter_mut() {
                        if let Value::String(text) = item {
                            if let Some(cut) = self.cut_text(text) {
                                *text = cut;
                            }
                        }
                    }
                    todo.extend(items.iter_mut().map(|v| (v, depth + 1)));
                }
                Value::Object(_) | Value::Array(_) => return Some(Event::Drop),
                _ => (),
            }
        }
        (out != *params).then_some(Event::Rewrite { params: out })
    }
}
