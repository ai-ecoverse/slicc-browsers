use crate::{CredentialOrigins, ProtectedOrigins};
use serde::Deserialize;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CatalogRules {
    schema: u32,
    pub protected_origins: ProtectedOrigins,
    #[serde(default)]
    pub credential_origins: CredentialOrigins,
    seven: SevenRules,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SevenRules {
    origin_scheme: String,
    #[serde(rename = "originHostPattern", deserialize_with = "suffix")]
    suffix: String,
    excluded_labels: Vec<String>,
    #[serde(default)]
    excluded_label_prefixes: Vec<String>,
}

fn dns_label(s: &str) -> bool {
    s.len() <= 63
        && s.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && s.as_bytes().last().is_some_and(u8::is_ascii_alphanumeric)
        && s.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn suffix<'de, D: serde::Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    let pattern = String::deserialize(d)?;
    pattern
        .strip_prefix(r"^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.")
        .and_then(|s| s.strip_suffix('$'))
        .filter(|s| s.split(r"\.").all(dns_label))
        .map(|s| format!(".{}", s.replace(r"\.", ".")))
        .ok_or_else(|| serde::de::Error::custom("unsupported seven originHostPattern"))
}

impl CatalogRules {
    pub fn parse(input: &str) -> Result<Self, String> {
        let rules: Self = serde_json::from_str(input).map_err(|e| e.to_string())?;
        if rules.schema != crate::SCHEMA {
            return Err("unsupported catalog schema".into());
        }
        if rules.seven.origin_scheme != "https" {
            return Err("unsupported seven originScheme".into());
        }
        Ok(rules)
    }

    pub fn seven(&self, host: &str) -> bool {
        let seven = &self.seven;
        host.strip_suffix(&seven.suffix).is_some_and(|l| {
            dns_label(l)
                && !seven.excluded_labels.iter().any(|e| e == l)
                && !seven
                    .excluded_label_prefixes
                    .iter()
                    .any(|p| l.starts_with(p))
        })
    }
}
