use std::fmt::Write;
use std::sync::OnceLock;

#[derive(Clone, Debug, Default, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct StartupOptions {
    pub hook: String,
    pub secret: String,
    pub extra_origins: Vec<String>,
    pub catalog: String,
}

#[derive(serde::Deserialize)]
struct Bundle {
    gate: String,
    classifier: String,
}

fn quote(text: &str) -> String {
    let mut out = String::from("\"");
    for c in text.encode_utf16() {
        match c {
            32..=33 | 35..=91 | 93..=126 => out.push(c as u8 as char),
            _ => {
                let _ = write!(out, "\\u{c:04x}");
            }
        }
    }
    out.push('"');
    out
}

pub fn startup_script(source: &str, options: &StartupOptions) -> Result<String, String> {
    static GATE: OnceLock<Result<String, String>> = OnceLock::new();
    let id = |s: &str| {
        s.len() == 32
            && s.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    };
    if !id(&options.hook) || !id(&options.secret) || options.hook == options.secret {
        return Err("invalid startup options".into());
    }
    let gate = GATE
        .get_or_init(|| {
            serde_json::from_str::<Bundle>(include_str!("../startup-bundle.json"))
                .map(|b| {
                    b.gate.replacen(
                        "CLASSIFIER(config)",
                        &format!("{}(config)", b.classifier),
                        1,
                    )
                })
                .map_err(|e| e.to_string())
        })
        .as_ref()
        .map_err(Clone::clone)?;
    Ok(format!(
        "{gate}({},{},{},[{}],{});",
        quote(&format!("__sliccStartup{}", options.hook)),
        quote(&options.secret),
        quote(source),
        options
            .extra_origins
            .iter()
            .map(|s| quote(s))
            .collect::<Vec<_>>()
            .join(","),
        quote(&options.catalog)
    ))
}
