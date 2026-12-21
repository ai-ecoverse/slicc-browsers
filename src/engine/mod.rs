#![deny(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

mod client_tools;
mod delivery;
mod dispatch;
mod documents;
mod event;
mod event_lifecycle;
mod event_route;
mod event_worker;
mod evidence;
mod network_urls;
pub use evidence::{DocumentEvidence, EvidenceSource};
mod page;
mod pixels;
mod scope;
mod sealed;
mod settlement;
mod sheet_urls;
pub mod source_evidence;
mod source_wire;
pub use sealed::{project_sealed_payload, FailedNavigation};
pub use source_wire::{SourceAssessment, SourceEvidenceFacts};
mod snapshot;
pub use dispatch::{Command, DispatchFacts};
pub use event::Event;
mod recovery;
mod references;
mod reply;
mod rules;
mod storage;
use crate::ProtectedOrigins;
pub use page::{
    Capture, DocumentFrameDecision, DocumentPageDecision, FrameContext, FrameDecision,
    MeasuredFrame, MeasuredPage, PageDecision, PageFacts, PageFrame, ReadPageFacts, ReadPageFrame,
    Rect, Viewport,
};
pub use reply::{
    MeasuredReply, Observation, Projection, ReadReplyFacts, Refuse, Reply, ReplyFacts,
};
use rules::CatalogRules;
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

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Role {
    Seven,
    Slicc,
    Extra,
    Browser,
    Extension,
    File,
    Unparseable,
    #[default]
    Ordinary,
}

#[derive(Clone, Debug, Default, Eq, PartialEq, Deserialize, Serialize)]
pub struct UrlClass {
    pub protected: bool,
    pub role: Role,
    pub origin: Option<String>,
}

impl UrlClass {
    pub fn new(protected: bool, role: Role, origin: Option<String>) -> Self {
        Self {
            protected,
            role,
            origin,
        }
    }
}

#[derive(Clone, Debug, Default, Eq, PartialEq, Deserialize, Serialize)]
pub struct DocumentClass {
    #[serde(flatten)]
    pub class: UrlClass,
    pub sealed: bool,
}
impl From<UrlClass> for DocumentClass {
    fn from(class: UrlClass) -> Self {
        Self {
            class,
            sealed: false,
        }
    }
}
impl std::ops::Deref for DocumentClass {
    type Target = UrlClass;
    fn deref(&self) -> &UrlClass {
        &self.class
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Deserialize, Serialize)]
pub struct StorageKey {
    pub protected: bool,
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
    #[serde(default)]
    pub url: String,
    #[serde(rename = "type")]
    pub kind: Option<String>,
    #[serde(rename = "documentURL")]
    pub document_url: Option<String>,
    #[serde(rename = "unreachableURL", alias = "unreachableUrl")]
    pub unreachable_url: Option<String>,
    #[serde(default)]
    pub navigating: bool,
    #[serde(default)]
    pub previous: bool,
    pub opener: Option<String>,
    pub context_origin: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameFacts {
    #[serde(flatten)]
    pub target: TargetFacts,
    pub security_origin: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum OriginRead {
    #[default]
    None,
    Ok,
    Failed,
}

pub trait DocumentFacts {
    fn target_facts(&self) -> &TargetFacts;
    fn security_origin(&self) -> Option<&str> {
        None
    }
    fn origin_read(&self) -> OriginRead {
        OriginRead::None
    }
}
impl DocumentFacts for TargetFacts {
    fn target_facts(&self) -> &TargetFacts {
        self
    }
}
impl DocumentFacts for FrameFacts {
    fn target_facts(&self) -> &TargetFacts {
        &self.target
    }
    fn security_origin(&self) -> Option<&str> {
        self.security_origin.as_deref()
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadFrameFacts {
    #[serde(flatten)]
    pub frame: FrameFacts,
    #[serde(default)]
    pub origin_read: OriginRead,
}
impl DocumentFacts for ReadFrameFacts {
    fn target_facts(&self) -> &TargetFacts {
        &self.frame.target
    }
    fn security_origin(&self) -> Option<&str> {
        self.frame.security_origin.as_deref()
    }
    fn origin_read(&self) -> OriginRead {
        self.origin_read
    }
}
impl FrameFacts {
    pub fn new(target: TargetFacts, security_origin: Option<String>) -> Self {
        Self {
            target,
            security_origin,
        }
    }
    pub fn with_origin_read(self, origin_read: OriginRead) -> ReadFrameFacts {
        ReadFrameFacts {
            frame: self,
            origin_read,
        }
    }
}
impl TargetFacts {
    pub fn new(url: impl Into<String>) -> Self {
        Self {
            url: url.into(),
            ..Self::default()
        }
    }
    pub fn with_security_origin(self, security_origin: Option<String>) -> FrameFacts {
        FrameFacts {
            target: self,
            security_origin,
        }
    }
}

#[derive(Clone)]
pub struct Engine {
    catalog: CatalogRules,
    command_scope: crate::CommandScope,
    kept_origins: Vec<String>,
    extra: Vec<String>,
    extra_sites: Vec<(String, String)>,
    info: EngineInfo,
}

fn has(list: &[String], key: &str) -> bool {
    list.iter().any(|v| v == key)
}

fn host_name(name: Option<&str>) -> String {
    let name = name.unwrap_or_default();
    name.strip_suffix('.').unwrap_or(name).to_lowercase()
}

fn host(u: &Url) -> String {
    host_name(u.host_str())
}

fn origin(u: &Url) -> Option<String> {
    origin_of(u, u.host_str())
}

fn origin_of(u: &Url, name: Option<&str>) -> Option<String> {
    name.filter(|s| !s.is_empty())?;
    let mut o = format!("{}://{}", u.scheme(), host_name(name));
    if let Some(port) = u.port() {
        o.push(':');
        o.push_str(&port.to_string());
    }
    Some(o)
}

fn written_label(label: &str) -> String {
    if !label.is_ascii() {
        if let Ok(url::Host::Domain(d)) = url::Host::parse(&format!("{label}.a")) {
            if let Some(m) = d
                .strip_suffix(".a")
                .filter(|m| !m.is_empty() && !m.contains('.') && !m.starts_with("xn--"))
            {
                return m.to_owned();
            }
        }
    }
    label.to_ascii_lowercase()
}

fn written_url(text: &str) -> Option<(Url, String)> {
    let text: String = text
        .trim_matches(|c: char| c <= ' ')
        .chars()
        .filter(|c| !matches!(c, '\t' | '\n' | '\r'))
        .collect();
    let (scheme, rest) = text.split_once(':')?;
    if !["http", "https", "ws", "wss", "ftp"]
        .iter()
        .any(|s| scheme.eq_ignore_ascii_case(s))
    {
        return None;
    }
    let rest = rest.trim_start_matches(['/', '\\']);
    let (authority, tail) = rest.split_at(rest.find(['/', '\\', '?', '#']).unwrap_or(rest.len()));
    let (userinfo, host_port) = authority.split_at(authority.rfind('@').map_or(0, |i| i + 1));
    let (raw, port) = host_port.split_at(host_port.find(':').unwrap_or(host_port.len()));
    let decoded = percent_encoding::percent_decode_str(raw).decode_utf8_lossy();
    if decoded
        .chars()
        .any(|c| c <= ' ' || "#%/:<>?@[\\]^|\u{7f}".contains(c))
    {
        return None;
    }
    let mut labels: Vec<&str> = decoded
        .split(['.', '\u{3002}', '\u{ff0e}', '\u{ff61}'])
        .collect();
    let root = labels.len() > 1 && labels.last() == Some(&"");
    if root {
        labels.pop();
    }
    if labels.iter().any(|l| l.is_empty()) {
        return None;
    }
    let mut host = labels
        .into_iter()
        .map(written_label)
        .collect::<Vec<_>>()
        .join(".");
    if root {
        host.push('.');
    }
    let url = Url::parse(&format!("{scheme}://{userinfo}x{port}{tail}")).ok()?;
    (url.host_str() == Some("x")).then_some((url, host))
}

fn parse_url(text: &str) -> Option<(Url, Option<String>)> {
    match Url::parse(text) {
        Ok(u) => Some((u, None)),
        Err(_) => written_url(text).map(|(u, host)| (u, Some(host))),
    }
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

impl Engine {
    pub fn embedded() -> Result<&'static Self, String> {
        static ENGINE: LazyLock<Result<Engine, String>> =
            LazyLock::new(|| Engine::from_catalog(crate::CATALOG));
        ENGINE.as_ref().map_err(Clone::clone)
    }

    #[allow(deprecated)]
    pub fn from_catalog(text: &str) -> Result<Self, String> {
        let mut catalog = CatalogRules::parse(text)?;
        let command_scope = scope::policy(catalog.command_scope.take())?;
        let kept_origins = catalog.protected_origins.kept_origins.clone();
        let digest = text.bytes().fold(0xcbf29ce484222325_u64, |h, b| {
            (h ^ u64::from(b)).wrapping_mul(0x100000001b3)
        });
        let info = EngineInfo {
            abi: ABI,
            catalog_schema: crate::SCHEMA,
            digest: format!("{digest:016x}"),
        };
        Ok(Self {
            catalog,
            command_scope,
            kept_origins,
            extra: Vec::new(),
            extra_sites: Vec::new(),
            info,
        })
    }

    fn without_extra_origins(&self) -> Self {
        let mut engine = self.clone();
        engine.extra.clear();
        engine.extra_sites.clear();
        engine
    }

    fn add_extra_origin(&mut self, raw: &str) -> Option<()> {
        let u = Url::parse(raw).ok()?;
        let o = origin(&u)?;
        match u.scheme() {
            "https" => self.extra.push(o.replacen("https:", "wss:", 1)),
            "http" => self.extra.push(o.replacen("http:", "ws:", 1)),
            _ => {}
        }
        self.extra.push(o);
        self.extra_sites.push((u.scheme().to_owned(), host(&u)));
        Some(())
    }

    pub fn try_with_extra_origins(&self, origins: &[String]) -> Result<Self, String> {
        let mut engine = self.without_extra_origins();
        for (i, raw) in origins.iter().enumerate() {
            engine
                .add_extra_origin(raw)
                .ok_or_else(|| format!("invalid extraOrigins[{i}]"))?;
        }
        Ok(engine)
    }

    pub fn with_extra_origins(&self, origins: &[String]) -> Self {
        let mut engine = self.without_extra_origins();
        for raw in origins {
            engine.add_extra_origin(raw);
        }
        engine
    }

    pub fn info(&self) -> &EngineInfo {
        &self.info
    }

    fn rules(&self) -> &ProtectedOrigins {
        &self.catalog.protected_origins
    }

    fn unwrapped(
        &self,
        (mut u, mut written): (Url, Option<String>),
    ) -> Option<(Url, Option<String>)> {
        for _ in 0..8 {
            if !has(&self.rules().inner_schemes, u.scheme()) {
                return Some((u, written));
            }
            (u, written) = parse_url(u.as_str().split_once(':')?.1)?;
        }
        (!has(&self.rules().inner_schemes, u.scheme())).then_some((u, written))
    }

    pub fn unparseable(&self, text: &str) -> bool {
        !exempt(text)
            && match parse_url(text).and_then(|p| self.unwrapped(p)) {
                None => true,
                Some((_, None)) => false,
                Some(_) => self.url_class(text).role == Role::Unparseable,
            }
    }

    fn inheriting_about(&self, u: &Url) -> bool {
        u.scheme() == "about"
            && has(
                &self.rules().inheriting,
                &format!("about:{}", u.path().to_lowercase()),
            )
    }

    pub fn inheriting(&self, text: &str) -> bool {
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
        name: Option<&str>,
        h: &str,
        o: Option<&str>,
        direct_https: bool,
    ) -> Option<Role> {
        let r = self.rules();
        let s = u.scheme();
        use crate::origin_policy::{DomainRole, OriginPolicy};
        let policy = OriginPolicy {
            any_schemes: &r.any_schemes,
            protected_schemes: &r.protected_schemes,
            scheme_exceptions: &r.scheme_exceptions,
            schemes: &r.schemes,
            domains: &r.domains,
            hosts: &r.hosts,
            extra: &self.extra,
        };
        match policy.classify(
            s,
            h,
            o.unwrap_or_default(),
            r.zones
                .iter()
                .map(|z| (z.domain.as_str(), z.unprotected_labels.as_slice())),
        ) {
            DomainRole::Ordinary => None,
            DomainRole::Extra => Some(Role::Extra),
            DomainRole::Scheme => Some(if s == "file" {
                Role::File
            } else if has(&r.extension_frames.schemes, s) {
                Role::Extension
            } else {
                Role::Browser
            }),
            DomainRole::Site => Some(
                if direct_https && s == "https" && name.is_some_and(|host| self.catalog.seven(host))
                {
                    Role::Seven
                } else {
                    Role::Slicc
                },
            ),
        }
    }

    fn classified(&self, parsed: (Url, Option<String>)) -> Option<(Url, Option<String>)> {
        self.unwrapped(parsed)
            .map(|(u, written)| (self.alias(u), written))
            .filter(|(u, _)| !has(&self.rules().inner_schemes, u.scheme()))
    }

    fn classified_text(&self, text: &str) -> Option<(Url, Option<String>)> {
        parse_url(text).and_then(|p| self.classified(p))
    }

    fn protecting_suffix(&self, h: &str) -> Option<&str> {
        let r = self.rules();
        r.zones
            .iter()
            .map(|z| z.domain.as_str())
            .chain(r.domains.iter().map(String::as_str))
            .find(|d| under(h, d))
    }

    pub fn url_class(&self, text: &str) -> UrlClass {
        let parsed = parse_url(text);
        let direct_https = parsed.as_ref().is_some_and(|(u, _)| u.scheme() == "https");
        let invalid = !exempt(text);
        let unparseable = UrlClass {
            protected: invalid && self.rules().unparseable == "protected",
            role: if invalid {
                Role::Unparseable
            } else {
                Role::Ordinary
            },
            origin: None,
        };
        let Some((u, written)) = parsed.and_then(|p| self.classified(p)) else {
            return unparseable;
        };
        let name = written.as_deref().or(u.host_str());
        let h = host_name(name);
        let origin = origin_of(&u, name.filter(|n| n.is_ascii()));
        let protected = self.protected_role(&u, name, &h, origin.as_deref(), direct_https);
        if written.is_some() && !matches!(protected, Some(Role::Seven | Role::Slicc)) {
            return unparseable;
        }
        let origin = origin.or_else(|| origin_of(&u, self.protecting_suffix(&h)));
        let role = protected.unwrap_or(Role::Ordinary);
        UrlClass {
            protected: protected.is_some(),
            role,
            origin,
        }
    }

    pub fn url(&self, text: &str) -> bool {
        self.url_class(text).protected
    }

    fn protected_raw_url(&self, text: &str) -> bool {
        let r = self.rules();
        let mut text = text.trim();
        while let Some((scheme, rest)) = text.split_once(':') {
            if r.inner_schemes
                .iter()
                .any(|s| scheme.eq_ignore_ascii_case(s))
            {
                text = rest;
                continue;
            }
            if r.protected_schemes
                .iter()
                .chain(&r.any_schemes)
                .any(|s| scheme.eq_ignore_ascii_case(s))
            {
                return true;
            }
            break;
        }
        let Some(authority) = text
            .strip_prefix("//")
            .or_else(|| text.split_once(':')?.1.strip_prefix("//"))
        else {
            return false;
        };
        let authority = authority
            .split(['/', '?', '#', '\\'])
            .next()
            .unwrap_or_default();
        let host_port = authority.rsplit('@').next().unwrap_or_default();
        let host = if host_port.starts_with('[') {
            host_port.split_inclusive(']').next().unwrap_or_default()
        } else {
            host_port.split(':').next().unwrap_or_default()
        };
        let decoded = percent_encoding::percent_decode_str(host).decode_utf8_lossy();
        let host = decoded
            .strip_suffix('.')
            .unwrap_or(&decoded)
            .to_ascii_lowercase();
        r.hosts
            .iter()
            .chain(&r.domains)
            .chain(r.zones.iter().map(|z| &z.domain))
            .any(|h| under(&host, h))
            || self.extra_sites.iter().any(|(_, h)| h == &host)
    }

    pub fn url_read_only(&self, text: &str) -> bool {
        let class = self.url_class(text);
        if class.role == Role::Unparseable {
            self.protected_raw_url(text)
        } else {
            class.protected
        }
    }

    pub fn target_document_class(&self, document: &impl DocumentFacts) -> DocumentClass {
        let facts = document.target_facts();
        let error = &self.rules().error_page.url;
        let error_document = !error.is_empty() && facts.document_url.as_ref() == Some(error);
        let url = if error_document { error } else { &facts.url };
        let reported = facts.unreachable_url.as_deref().filter(|u| !u.is_empty());
        let target_url = (error_document && facts.url != *error && !facts.url.is_empty())
            .then_some(facts.url.as_str());
        let failed = reported
            .filter(|u| self.url(u))
            .or(target_url.filter(|u| self.url(u)))
            .or(reported)
            .or(target_url);
        self.own_document(
            url,
            facts.kind.as_deref(),
            failed,
            document
                .security_origin()
                .into_iter()
                .chain(facts.context_origin.as_deref()),
            document.origin_read(),
        )
    }

    pub fn frame_document_class(&self, facts: &impl DocumentFacts) -> DocumentClass {
        self.target_document_class(facts)
    }
    pub fn target_class(&self, facts: &TargetFacts) -> UrlClass {
        self.target_document_class(facts).class
    }
    pub fn frame_class(&self, facts: &FrameFacts) -> UrlClass {
        self.frame_document_class(facts).class
    }
    pub fn sealed(&self, facts: &impl DocumentFacts) -> bool {
        self.target_document_class(facts).sealed
    }
    pub fn frame(&self, facts: &impl DocumentFacts) -> bool {
        self.frame_document_class(facts).protected
    }
    pub fn target(&self, facts: &TargetFacts) -> bool {
        self.target_class(facts).protected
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

    pub fn zone_host(&self, host: &str) -> bool {
        self.rules().zones.iter().any(|zone| zone.protects(host))
    }

    pub fn credential_host(&self, text: &str) -> bool {
        let Some(written) = text
            .get(..8)
            .filter(|s| s.eq_ignore_ascii_case("https://"))
            .and_then(|_| text.get(8..))
        else {
            return false;
        };
        let authority = &written[..written.find(['/', '?', '#']).unwrap_or(written.len())];
        let written = match authority.split_once(':') {
            None => authority,
            Some((host, "443")) => host,
            Some(_) => return false,
        };
        let Ok(u) = Url::parse(text) else {
            return false;
        };
        let Some(url::Host::Domain(h)) = u.host() else {
            return false;
        };
        let r = self.rules();
        u.scheme() == "https"
            && u.username().is_empty()
            && u.password().is_none()
            && u.port().is_none()
            && written.eq_ignore_ascii_case(h)
            && r.zones.iter().any(|z| {
                z.protects(h)
                    && h.strip_suffix(z.domain.as_str())
                        .and_then(|prefix| prefix.strip_suffix('.'))
                        .is_some_and(|label| has(&z.credential_labels, label))
            })
            && !has(&r.hosts, h)
            && !r.domains.iter().any(|d| under(h, d))
            && !self.catalog.seven(h)
            && !self.extra_sites.iter().any(|(_, site)| site == h)
            && self.url_class(text).role == Role::Slicc
    }

    pub fn refusal(&self, key: &str) -> Result<&str, String> {
        self.catalog
            .refusals
            .get(key)
            .map(String::as_str)
            .ok_or_else(|| format!("unknown refusal key: {key}"))
    }

    pub fn cookie_domain(&self, text: &str) -> bool {
        let d = domain(text);
        let r = self.rules();
        !d.is_empty()
            && (r.protects_normal(&d)
                || r.zone_ancestor(&d)
                || r.domains
                    .iter()
                    .chain(&r.hosts)
                    .chain(self.extra_sites.iter().map(|(_, h)| h))
                    .any(|h| under(h, &d)))
    }

    pub fn storage_key(&self, key: &str) -> StorageKey {
        StorageKey {
            protected: self.storage_key_class(key).protected,
        }
    }

    pub fn foreign_world(&self, text: &str) -> bool {
        let Ok(u) = Url::parse(text) else {
            return !exempt(text);
        };
        self.rules()
            .extension_worlds
            .as_ref()
            .is_some_and(|worlds| has(&worlds.schemes, u.scheme()))
            && !origin(&u).is_some_and(|o| has(&self.extra, &o))
    }

    pub fn extension_frame(&self, text: &str) -> bool {
        Url::parse(text).is_ok_and(|u| {
            has(&self.rules().extension_frames.schemes, u.scheme())
                && !origin(&u).is_some_and(|o| has(&self.extra, &o))
        })
    }

    pub fn har(&self, request_url: &str) -> Har {
        self.har_for_frame(request_url, Some(false))
    }

    pub fn har_for_frame(&self, request_url: &str, owner_protected: Option<bool>) -> Har {
        if owner_protected != Some(false) || self.url(request_url) {
            Har::Exclude
        } else {
            Har::Include
        }
    }
}
