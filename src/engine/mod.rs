#![deny(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use crate::{CredentialOrigins, ProtectedOrigins, Seven};
use regex_lite::Regex;
use serde::{Deserialize, Serialize};
use std::sync::LazyLock;
use url::Url;

pub const ABI: u32 = 1;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineInfo {
    pub abi: u32,
    pub catalog_schema: u32,
    pub digest: String,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Role {
    Seven,
    Slicc,
    Extra,
    Browser,
    Extension,
    File,
    Unparseable,
    Credential,
    Ordinary,
}

#[derive(Clone, Debug, Eq, PartialEq, Deserialize, Serialize)]
pub struct UrlClass {
    pub protected: bool,
    pub role: Role,
    pub origin: Option<String>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Har {
    Include,
    Exclude,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetFacts {
    pub url: String,
    #[serde(rename = "type")]
    pub kind: Option<String>,
    #[serde(rename = "documentURL")]
    pub document_url: Option<String>,
    #[serde(rename = "unreachableURL")]
    pub unreachable_url: Option<String>,
    #[serde(default)]
    pub navigating: bool,
    #[serde(default)]
    pub previous: bool,
    pub opener: Option<String>,
    pub context_origin: Option<String>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CatalogRules {
    schema: u32,
    seven: Seven,
    protected_origins: ProtectedOrigins,
    #[serde(default)]
    credential_origins: CredentialOrigins,
}

#[derive(Clone)]
pub struct Engine {
    catalog: CatalogRules,
    seven: Regex,
    kept_origins: Vec<String>,
    extra: Vec<String>,
    extra_hosts: Vec<String>,
    credential_hosts: Vec<String>,
    info: EngineInfo,
}

fn has(list: &[String], key: &str) -> bool {
    list.iter().any(|v| v == key)
}

fn host(u: &Url) -> String {
    let name = u.host_str().unwrap_or_default();
    name.strip_suffix('.').unwrap_or(name).to_lowercase()
}

fn origin(u: &Url) -> Option<String> {
    u.host_str().filter(|s| !s.is_empty())?;
    let mut o = format!("{}://{}", u.scheme(), host(u));
    if let Some(port) = u.port() {
        o.push(':');
        o.push_str(&port.to_string());
    }
    Some(o)
}

fn under(host: &str, domain: &str) -> bool {
    host == domain || host.strip_suffix(domain).is_some_and(|p| p.ends_with('.'))
}

fn domain(text: &str) -> String {
    let d = text.strip_prefix('.').unwrap_or(text);
    d.strip_suffix('.').unwrap_or(d).to_lowercase()
}

fn bare_https(u: &Url) -> bool {
    u.scheme() == "https" && u.port().is_none()
}

fn exempt(text: &str) -> bool {
    matches!(text, "" | "null" | "://")
}

fn http_url(text: &str) -> Option<Url> {
    Url::parse(text)
        .ok()
        .filter(|u| matches!(u.scheme(), "http" | "https"))
}

fn storage_parts(key: &str) -> (&str, impl Iterator<Item = &str>) {
    let mut parts = key.split('^');
    (
        parts.next().unwrap_or_default(),
        parts.filter_map(|p| p.strip_prefix('0')),
    )
}

impl Engine {
    pub fn embedded() -> Result<&'static Self, String> {
        static ENGINE: LazyLock<Result<Engine, String>> =
            LazyLock::new(|| Engine::from_catalog(crate::CATALOG));
        ENGINE.as_ref().map_err(Clone::clone)
    }

    pub fn from_catalog(text: &str) -> Result<Self, String> {
        let catalog: CatalogRules = serde_json::from_str(text).map_err(|e| e.to_string())?;
        if catalog.schema != crate::SCHEMA {
            return Err(format!("unsupported catalog schema {}", catalog.schema));
        }
        let seven = Regex::new(&catalog.seven.origin_host_pattern).map_err(|e| e.to_string())?;
        let kept_origins = catalog
            .protected_origins
            .kept_origins
            .iter()
            .filter_map(|o| Url::parse(o).ok())
            .filter(bare_https)
            .filter_map(|u| origin(&u))
            .collect();
        let credential_hosts = catalog
            .credential_origins
            .origins
            .iter()
            .filter_map(|o| Url::parse(o).ok())
            .map(|u| host(&u))
            .filter(|h| !h.is_empty())
            .collect();
        let digest = text.bytes().fold(0xcbf29ce484222325_u64, |h, b| {
            (h ^ u64::from(b)).wrapping_mul(0x100000001b3)
        });
        let info = EngineInfo {
            abi: ABI,
            catalog_schema: catalog.schema,
            digest: format!("{digest:016x}"),
        };
        Ok(Self {
            catalog,
            seven,
            kept_origins,
            credential_hosts,
            extra: Vec::new(),
            extra_hosts: Vec::new(),
            info,
        })
    }

    pub fn with_extra_origins(&self, origins: &[String]) -> Self {
        let mut engine = self.clone();
        engine.extra.clear();
        engine.extra_hosts.clear();
        for u in origins.iter().filter_map(|o| Url::parse(o).ok()) {
            if let Some(o) = origin(&u) {
                engine.extra.push(o);
                engine.extra_hosts.push(host(&u));
            }
        }
        engine
    }

    pub fn info(&self) -> &EngineInfo {
        &self.info
    }

    fn rules(&self) -> &ProtectedOrigins {
        &self.catalog.protected_origins
    }

    fn unwrapped(&self, mut u: Url) -> Option<Url> {
        for _ in 0..8 {
            if !has(&self.rules().inner_schemes, u.scheme()) {
                return Some(u);
            }
            u = Url::parse(u.as_str().split_once(':')?.1).ok()?;
        }
        (!has(&self.rules().inner_schemes, u.scheme())).then_some(u)
    }

    pub fn unparseable(&self, text: &str) -> bool {
        !exempt(text)
            && Url::parse(text)
                .ok()
                .and_then(|u| self.unwrapped(u))
                .is_none()
    }

    fn inheriting_about(&self, u: &Url) -> bool {
        u.scheme() == "about"
            && has(
                &self.rules().inheriting,
                &format!("about:{}", u.path().to_lowercase()),
            )
    }

    fn inheriting(&self, text: &str) -> bool {
        text.is_empty() || Url::parse(text).is_ok_and(|u| self.inheriting_about(&u))
    }

    fn alias(&self, u: Url) -> Url {
        let scheme = &self.rules().about_scheme;
        if u.scheme() != "about" || scheme.is_empty() || self.inheriting_about(&u) {
            return u;
        }
        let text = format!("{scheme}://{}", &u[url::Position::BeforePath..]);
        Url::parse(&text).unwrap_or(u)
    }

    fn protected_role(
        &self,
        u: &Url,
        h: &str,
        o: Option<&str>,
        direct_https: bool,
    ) -> Option<Role> {
        let r = self.rules();
        let s = u.scheme();
        if has(&r.any_schemes, s) || has(&r.protected_schemes, s) {
            if !has(&r.any_schemes, s) && has(&r.scheme_exceptions, &format!("{s}://{h}")) {
                return None;
            }
            return Some(if s == "file" {
                Role::File
            } else if has(&r.extension_frames.schemes, s) {
                Role::Extension
            } else {
                Role::Browser
            });
        }
        if has(&r.schemes, s) && (has(&r.hosts, h) || r.domains.iter().any(|d| under(h, d))) {
            let label = self
                .seven
                .captures(h)
                .and_then(|c| c.get(1))
                .map(|m| m.as_str());
            if direct_https
                && s == "https"
                && s == self.catalog.seven.origin_scheme
                && label.is_some_and(|l| self.catalog.seven.is_seven_label(l))
            {
                return Some(Role::Seven);
            }
            return Some(Role::Slicc);
        }
        o.filter(|o| has(&self.extra, o)).map(|_| Role::Extra)
    }

    pub fn url_class(&self, text: &str) -> UrlClass {
        let parsed = Url::parse(text).ok();
        let direct_https = parsed.as_ref().is_some_and(|u| u.scheme() == "https");
        let credential = parsed
            .as_ref()
            .is_some_and(|u| self.credential_host_match(u));
        let Some(u) = parsed
            .and_then(|u| self.unwrapped(u))
            .map(|u| self.alias(u))
            .filter(|u| !has(&self.rules().inner_schemes, u.scheme()))
        else {
            let invalid = !exempt(text);
            return UrlClass {
                protected: invalid && self.rules().unparseable == "protected",
                role: if invalid {
                    Role::Unparseable
                } else {
                    Role::Ordinary
                },
                origin: None,
            };
        };
        let h = host(&u);
        let origin = origin(&u);
        let protected = self.protected_role(&u, &h, origin.as_deref(), direct_https);
        let role = protected.unwrap_or(if credential {
            Role::Credential
        } else {
            Role::Ordinary
        });
        UrlClass {
            protected: protected.is_some(),
            role,
            origin,
        }
    }

    pub fn url(&self, text: &str) -> bool {
        self.url_class(text).protected
    }

    pub fn url_read_only(&self, text: &str) -> bool {
        let class = self.url_class(text);
        class.protected && class.role != Role::Unparseable
    }

    pub fn target(&self, facts: &TargetFacts) -> bool {
        let r = self.rules();
        if facts
            .kind
            .as_ref()
            .is_some_and(|t| !t.is_empty() && has(&r.target_types, t))
        {
            return true;
        }
        if !r.error_page.url.is_empty()
            && facts.document_url.as_ref() == Some(&r.error_page.url)
            && facts.unreachable_url.as_ref() == Some(&facts.url)
            && !facts.navigating
        {
            return facts.previous;
        }
        if self.inheriting(&facts.url) {
            return facts.previous
                || matches!(facts.opener.as_deref(), Some("protected" | "unknown"))
                || facts
                    .context_origin
                    .as_deref()
                    .is_some_and(|o| o != "about://" && o.to_lowercase().starts_with("about:"));
        }
        self.url(&facts.url)
    }

    pub fn kept(&self, text: &str) -> bool {
        Url::parse(text)
            .ok()
            .filter(bare_https)
            .and_then(|u| origin(&u))
            .is_some_and(|o| has(&self.kept_origins, &o))
    }

    pub fn kept_target(&self, facts: &TargetFacts) -> bool {
        if self.inheriting(&facts.url) {
            facts
                .context_origin
                .as_ref()
                .is_some_and(|o| has(&self.kept_origins, o))
        } else {
            self.kept(&facts.url)
        }
    }

    pub fn cookie_domain(&self, text: &str) -> bool {
        let d = domain(text);
        let r = self.rules();
        !d.is_empty()
            && (r.domains.iter().any(|h| under(&d, h))
                || r.domains
                    .iter()
                    .chain(&r.hosts)
                    .chain(&self.extra_hosts)
                    .any(|h| under(h, &d)))
    }

    pub fn storage_key(&self, key: &str) -> bool {
        let (first, mut sites) = storage_parts(key);
        self.url_read_only(first) || sites.any(|s| self.url_read_only(s))
    }

    pub fn extension_frame(&self, text: &str) -> bool {
        Url::parse(text).is_ok_and(|u| {
            has(&self.rules().extension_frames.schemes, u.scheme())
                && !origin(&u).is_some_and(|o| has(&self.extra, &o))
        })
    }

    fn credential_host_match(&self, u: &Url) -> bool {
        matches!(u.scheme(), "http" | "https") && has(&self.credential_hosts, &host(u))
    }

    pub fn credential_url(&self, text: &str) -> bool {
        Url::parse(text).is_ok_and(|u| self.credential_host_match(&u))
    }

    pub fn credential_cookie_domain(&self, text: &str) -> bool {
        let d = domain(text);
        !d.is_empty() && self.credential_hosts.iter().any(|h| under(h, &d))
    }

    pub fn credential_top_level_site(&self, text: &str) -> bool {
        http_url(text).is_some_and(|u| {
            let site = host(&u);
            self.credential_hosts.iter().any(|h| under(h, &site))
        })
    }

    pub fn credential_storage_key(&self, key: &str) -> bool {
        let (first, mut sites) = storage_parts(key);
        self.credential_url(first) || sites.any(|s| self.credential_top_level_site(s))
    }

    pub fn credential_hosts(&self) -> &[String] {
        &self.credential_hosts
    }

    pub fn credential_refusal(&self) -> &str {
        &self.catalog.credential_origins.refusal
    }

    pub fn har(&self, request_url: &str) -> Har {
        if self.url(request_url) {
            Har::Exclude
        } else {
            Har::Include
        }
    }
}
