use super::{Engine, Event};
use serde_json::Value;
use url::Url;

const SCHEMES: [&str; 4] = ["https:", "http:", "wss:", "ws:"];
const DOMAINS: [&str; 6] = ["Network.", "Fetch.", "Audits.", "Log.", "Console.", "CSS."];

const TRAILING: [char; 9] = [')', ';', ',', '.', '>', '"', '\'', ']', '}'];

fn delimiter(c: char) -> bool {
    c.is_whitespace() || matches!(c, '<' | '>' | '"' | '\'')
}

fn slashed(hay: &str, scheme: &str) -> Option<usize> {
    let mut from = 0;
    while let Some(i) = hay[from..].find(scheme).map(|i| from + i) {
        let next = hay.as_bytes().get(i + scheme.len()..i + scheme.len() + 2);
        if next.is_some_and(|b| b.iter().all(|c| matches!(c, b'/' | b'\\'))) {
            return Some(i);
        }
        from = i + 1;
    }
    None
}

fn references(name: &str, value: &str) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    match name.to_ascii_lowercase().as_str() {
        "location" | "content-location" => out.push((0, value.len())),
        "link" => {
            let mut at = 0;
            while let Some(open) = value[at..].find('<').map(|o| at + o + 1) {
                let close = value[open..].find('>').map_or(value.len(), |c| open + c);
                out.push((open, close));
                at = close;
            }
        }
        "refresh" => {
            if let Some(range) = refresh_target(value) {
                out.push(range);
            }
        }
        _ => (),
    }
    out
}

fn refresh_target(value: &str) -> Option<(usize, usize)> {
    let skip = |at: usize| at + value[at..].len() - value[at..].trim_start().len();
    let mut at = skip(0);
    at += value[at..].len()
        - value[at..]
            .trim_start_matches(|c: char| c.is_ascii_digit() || c == '.')
            .len();
    at = skip(at);
    if value[at..].starts_with([';', ',']) {
        at = skip(at + 1);
    }
    if value
        .get(at..at + 3)
        .is_some_and(|k| k.eq_ignore_ascii_case("url"))
    {
        let eq = skip(at + 3);
        if value[eq..].starts_with('=') {
            at = skip(eq + 1);
        }
    }
    let rest = value[at..].trim_end();
    let start = at + rest.len() - rest.trim_start_matches(['\'', '"']).len();
    let end = at + rest.trim_end_matches(['\'', '"']).len();
    (start < end).then_some((start, end))
}

fn header_lines(text: &str) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    let mut at = 0;
    for line in text.split_inclusive('\n') {
        let body = line.trim_end_matches(['\r', '\n']);
        if let Some(colon) = body.find(':') {
            let value = &body[colon + 1..];
            let skip = value.len() - value.trim_start().len();
            let start = at + colon + 1 + skip;
            for (s, e) in references(&body[..colon], &value[skip..]) {
                out.push((start + s, start + e));
            }
        }
        at += line.len();
    }
    out
}

fn request_target(text: &str) -> Vec<(usize, usize)> {
    let line = text.split(['\r', '\n']).next().unwrap_or_default();
    let mut parts = line.match_indices(' ').map(|(i, _)| i);
    match (parts.next(), parts.next()) {
        (Some(a), Some(b)) if b > a + 1 => vec![(a + 1, b)],
        _ => Vec::new(),
    }
}

fn apply(
    text: &mut String,
    ranges: Vec<(usize, usize)>,
    mut with: impl FnMut(&str) -> Option<String>,
) {
    for (start, end) in ranges.into_iter().rev() {
        if let Some(cut) = text.get(start..end).and_then(&mut with) {
            text.replace_range(start..end, &cut);
        }
    }
}

impl Engine {
    fn cut_text(&self, text: &str) -> Option<String> {
        let lower = text.to_ascii_lowercase();
        let mut out = String::new();
        let (mut last, mut at) = (0, 0);
        while let Some(start) = SCHEMES
            .iter()
            .filter_map(|s| slashed(&lower[at..], s))
            .min()
            .map(|offset| at + offset)
        {
            let token = text[start..]
                .find(delimiter)
                .map_or(text.len(), |e| start + e);
            let url = text[start..token].trim_end_matches(TRAILING);
            if self.url_read_only(url) {
                let end = text[start..]
                    .find(char::is_whitespace)
                    .map_or(text.len(), |e| start + e);
                let stop = start + text[start..end].trim_end_matches(TRAILING).len();
                out.push_str(&text[last..start]);
                out.push_str(&self.url_class(url).origin.unwrap_or_default());
                last = stop;
                at = stop;
            } else {
                at = token;
            }
        }
        (last > 0).then(|| out + &text[last..])
    }

    fn cut_string(&self, text: &str) -> Option<String> {
        if Url::parse(text).is_ok() && self.url_read_only(text) {
            let origin = self.url_class(text).origin.unwrap_or_default();
            return (origin != text).then_some(origin);
        }
        self.cut_text(text)
    }

    fn resolved_origin(&self, base: Option<&Url>, reference: &str) -> Option<String> {
        let neutral;
        let base = match base {
            Some(base) => base,
            None => {
                neutral = Url::parse("https://ordinary.invalid/").ok()?;
                &neutral
            }
        };
        base.join(reference)
            .ok()
            .filter(|u| self.url_read_only(u.as_str()))
            .map(|u| self.url_class(u.as_str()).origin.unwrap_or_default())
    }

    fn cut_references(
        &self,
        map: &mut serde_json::Map<String, Value>,
        base: Option<&Url>,
        own: bool,
    ) {
        if let (Some(Value::String(name)), Some(Value::String(_))) =
            (map.get("name"), map.get("value"))
        {
            let name = name.clone();
            if let Some(Value::String(text)) = map.get_mut("value") {
                let ranges = references(&name, text);
                apply(text, ranges, |r| self.resolved_origin(base, r));
            }
        }
        if let Some(Value::Object(headers)) = map.get_mut("headers") {
            for (name, value) in headers.iter_mut() {
                if let Value::String(text) = value {
                    let ranges = references(name, text);
                    apply(text, ranges, |r| self.resolved_origin(base, r));
                }
            }
        }
        if let Some(Value::String(text)) = map.get_mut("headersText") {
            let ranges = header_lines(text);
            apply(text, ranges, |r| self.resolved_origin(base, r));
        }
        if let Some(Value::String(text)) = map.get_mut("requestHeadersText").filter(|_| own) {
            let ranges = request_target(text);
            apply(text, ranges, |_| Some("/".into()));
        }
    }

    fn cut_object(&self, map: &mut serde_json::Map<String, Value>) {
        let own = map
            .get("url")
            .and_then(Value::as_str)
            .filter(|u| self.url_read_only(u))
            .map(str::to_owned);
        let base = map
            .get("url")
            .and_then(Value::as_str)
            .and_then(|u| Url::parse(u).ok());
        self.cut_references(map, base.as_ref(), own.is_some());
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
                    if let Some(cut) = self.cut_string(text) {
                        *text = cut;
                    }
                }
                _ => (),
            }
        }
    }

    pub(super) fn network_event(&self, method: &str, params: &Value) -> Option<Event> {
        if !DOMAINS.iter().any(|d| method.starts_with(d)) {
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
                            if let Some(cut) = self.cut_string(text) {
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
