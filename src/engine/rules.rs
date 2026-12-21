use crate::{CommandScope, ProtectedOrigins};
use serde::Deserialize;
use std::collections::BTreeMap;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CatalogRules {
    schema: u32,
    pub protected_origins: ProtectedOrigins,
    pub command_scope: Option<CommandScope>,
    #[serde(default)]
    pub refusals: BTreeMap<String, String>,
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

fn hostname(s: &str) -> bool {
    s.len() <= 253
        && s.split('.').all(dns_label)
        && url::Host::parse(s).is_ok_and(|h| h.to_string() == s)
}

fn scheme(s: &str) -> bool {
    s.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
        && s.bytes().all(|b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'+' | b'-' | b'.')
        })
}

fn method(s: &str) -> bool {
    s.split_once('.').is_some_and(|(domain, method)| {
        domain
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_uppercase)
            && method
                .as_bytes()
                .first()
                .is_some_and(u8::is_ascii_lowercase)
            && [domain, method]
                .iter()
                .all(|s| s.bytes().all(|b| b.is_ascii_alphabetic()))
    })
}

fn field(name: &str, valid: bool) -> Result<(), String> {
    if valid {
        Ok(())
    } else {
        Err(format!("invalid protectedOrigins.{name}"))
    }
}

fn validate(r: &ProtectedOrigins) -> Result<(), String> {
    field("unparseable", r.unparseable == "protected")?;
    if let Some(list) = &r.sealed_allowed {
        field("sealedAllowed", list.iter().all(|s| method(s)))?;
    }
    if let Some(rule) = &r.document_lock {
        field(
            "documentLock",
            rule.commands == "sealedAllowed" && rule.withhold_events == "sealedEvents",
        )?;
        if let Some(reads) = &rule.projected_tree_reads {
            field(
                "documentLock.projectedTreeReads",
                reads == &["Page.getFrameTree", "Page.getResourceTree"],
            )?;
        }
    }
    if let Some(sources) = &r.sealed_preload_sources {
        field(
            "sealedPreloadSources",
            sources.iter().all(|s| {
                s.is_empty()
                    || s.strip_prefix("//# sourceURL=").is_some_and(|v| {
                        !v.is_empty()
                            && v.bytes()
                                .all(|b| b.is_ascii_alphanumeric() || b":._/-".contains(&b))
                    })
            }),
        )?;
    }
    for (name, list) in [
        ("sealedContent", &r.sealed_content),
        ("sealedEvents", &r.sealed_events),
    ] {
        let Some(list) = list else { continue };
        field(
            name,
            list.iter().all(|s| {
                method(s)
                    || s.strip_suffix(".*")
                        .is_some_and(|d| method(&format!("{d}.method")))
            }),
        )?;
    }
    for (name, values) in [("hosts", &r.hosts), ("domains", &r.domains)] {
        field(name, values.iter().all(|s| hostname(s)))?;
    }
    for zone in &r.zones {
        field("zones.domain", hostname(&zone.domain))?;
        field(
            "zones.unprotectedLabels",
            zone.unprotected_labels.iter().all(|s| dns_label(s)),
        )?;
        field(
            "zones.credentialLabels",
            zone.credential_labels.iter().all(|s| dns_label(s)),
        )?;
    }
    if let Some(worlds) = &r.extension_worlds {
        field(
            "extensionWorlds.schemes",
            worlds.schemes.iter().all(|s| scheme(s)),
        )?;
    }
    let frames = &r.extension_frames;
    for (name, values) in [
        ("schemes", &r.schemes),
        ("innerSchemes", &r.inner_schemes),
        ("anySchemes", &r.any_schemes),
        ("protectedSchemes", &r.protected_schemes),
        ("extensionFrames.schemes", &frames.schemes),
    ] {
        field(name, values.iter().all(|s| scheme(s)))?;
    }
    field(
        "aboutScheme",
        r.about_scheme.is_empty() || scheme(&r.about_scheme),
    )?;
    field(
        "schemeExceptions",
        r.scheme_exceptions.iter().all(|s| {
            s.split_once("://")
                .is_some_and(|(sc, h)| scheme(sc) && hostname(h))
        }),
    )?;
    #[allow(deprecated)]
    let kept = &r.kept_origins;
    field(
        "keptOrigins",
        kept.iter()
            .all(|s| s.strip_prefix("https://").is_some_and(hostname)),
    )?;
    field(
        "inheriting",
        r.inheriting.iter().all(|s| {
            s.strip_prefix("about:")
                .is_some_and(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_lowercase()))
        }),
    )?;
    field(
        "targetTypes",
        r.target_types.iter().all(|s| !s.trim().is_empty()),
    )?;
    for (name, values) in [
        ("extensionFrames.whenShown", &frames.when_shown),
        ("extensionFrames.whilePresent", &frames.while_present),
    ] {
        field(name, values.iter().all(|s| method(s)))?;
    }
    Ok(())
}

impl CatalogRules {
    pub fn parse(input: &str) -> Result<Self, String> {
        let mut parser = serde_json::Deserializer::from_str(input);
        let rules: Self =
            serde_path_to_error::deserialize(&mut parser).map_err(|e| e.to_string())?;
        parser.end().map_err(|e| e.to_string())?;
        if rules.schema != crate::SCHEMA {
            return Err("unsupported catalog schema".into());
        }
        if rules.seven.origin_scheme != "https" {
            return Err("unsupported seven originScheme".into());
        }
        if rules
            .refusals
            .values()
            .any(|s| !s.starts_with("slicc: refused: "))
        {
            return Err("invalid catalog refusal text".into());
        }
        if rules.protected_origins.about_scheme.is_empty() {
            let raw: serde_json::Value = serde_json::from_str(input).map_err(|e| e.to_string())?;
            field(
                "aboutScheme",
                raw["protectedOrigins"].get("aboutScheme").is_none(),
            )?;
        }
        validate(&rules.protected_origins)?;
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
