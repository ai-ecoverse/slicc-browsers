use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Catalog {
    pub schema: u32,
    pub min_chromium_major: u32,
    pub browsers: Vec<Browser>,
    pub electron: Electron,
    pub rank: Rank,
    pub discovery: Discovery,
    pub seven: Seven,
    pub protected_origins: ProtectedOrigins,
    pub credential_origins: CredentialOrigins,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub refusals: BTreeMap<String, String>,
    pub profiles: Profiles,
    pub launch: Launch,
    pub platforms: Platforms,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogWithCommandScope {
    #[serde(flatten)]
    pub catalog: Catalog,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command_scope: Option<CommandScope>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandScope {
    pub known_domains: Vec<String>,
    pub never_forward: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CredentialOrigins {
    pub origins: Vec<String>,
    pub refusal: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Browser {
    pub id: String,
    pub name: String,
    pub channel: String,
    pub engine: String,
    pub chromium_version: bool,
    pub macos: MacOs,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub windows: Option<Windows>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub linux: Option<Linux>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MacOs {
    pub bundle_id: String,
    pub app: String,
    pub executable: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub data_dir: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Windows {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub roots: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub executables: Vec<Vec<String>>,
    pub data_root: String,
    pub data_dir: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub start_menu_internet: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Linux {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub bins: Vec<String>,
    #[serde(default, rename = "desktopIds", skip_serializing_if = "Vec::is_empty")]
    pub desktop_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flatpak: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snap: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub snap_data_dir: Vec<String>,
    pub config_dir: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub debs: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Electron {
    pub macos_apps: Vec<App>,
    pub debug_blocked: Vec<String>,
    pub id_prefix: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct App {
    pub bundle_id: String,
    pub name: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Rank {
    pub tiers: Tiers,
    pub chrome_id: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Tiers {
    pub seven_open: u8,
    pub endpoint: u8,
    pub chrome: u8,
    pub chromium: u8,
    pub electron: u8,
    pub six: u8,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Discovery {
    pub active_port_file: String,
    pub probe_ports: Vec<u16>,
    pub source_rank: BTreeMap<String, u8>,
    pub chrome_major_pattern: String,
    pub names: Names,
    pub process: Process,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Names {
    pub electron_user_agent: String,
    pub electron: String,
    pub products: BTreeMap<String, String>,
    pub fallback: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Process {
    pub unix: Vec<String>,
    pub windows: Vec<String>,
    pub port_flag: String,
    pub user_data_dir_flag: String,
    pub value_quotes: Vec<String>,
    pub value_stop: String,
    pub wrappers: Vec<String>,
    pub wrapper_suffixes: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Seven {
    pub origin_scheme: String,
    pub origin_host_pattern: String,
    pub excluded_labels: Vec<String>,
    #[serde(default)]
    pub excluded_label_prefixes: Vec<String>,
    pub site_pattern: String,
    pub switches: Vec<String>,
    pub disabled_features: Vec<String>,
    pub prefs: Vec<Pref>,
    pub discard_exceptions: Vec<DiscardException>,
    pub clean_exit: Vec<Pref>,
}

impl Seven {
    pub fn is_seven_label(&self, label: &str) -> bool {
        if label.is_empty() {
            return false;
        }
        if self.excluded_labels.iter().any(|e| e == label) {
            return false;
        }
        if self
            .excluded_label_prefixes
            .iter()
            .any(|p| label.starts_with(p.as_str()))
        {
            return false;
        }
        true
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ErrorPageRule {
    pub url: String,
    pub target: String,
    pub redact: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ExtensionWorldRule {
    pub schemes: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionFrameRule {
    pub schemes: Vec<String>,
    pub when_shown: Vec<String>,
    pub while_present: Vec<String>,
    pub shown_refusal: String,
    pub present_refusal: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProtectedOrigins {
    #[serde(default)]
    pub error_page: ErrorPageRule,
    pub domains: Vec<String>,
    pub hosts: Vec<String>,
    #[deprecated]
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub kept_origins: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub zones: Vec<ProtectedZone>,
    pub schemes: Vec<String>,
    pub inner_schemes: Vec<String>,
    pub any_schemes: Vec<String>,
    #[serde(default)]
    pub protected_schemes: Vec<String>,
    #[serde(default)]
    pub scheme_exceptions: Vec<String>,
    #[serde(default)]
    pub about_scheme: String,
    #[serde(default)]
    pub target_types: Vec<String>,
    pub inheriting: Vec<String>,
    #[serde(default)]
    pub unparseable: String,
    #[serde(default)]
    pub unparseable_refusal: String,
    #[serde(default)]
    pub extension_frames: ExtensionFrameRule,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extension_worlds: Option<ExtensionWorldRule>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sealed_allowed: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sealed_content: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sealed_events: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sealed_preload_sources: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub document_lock: Option<DocumentLockRule>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_startup_scripts: Option<ClientStartupScripts>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coverage: Option<Coverage>,
    #[serde(default = "default_protected_refusal")]
    pub refusal: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentLockRule {
    pub commands: String,
    pub withhold_events: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub projected_tree_reads: Option<Vec<String>>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientStartupScripts {
    pub methods: Vec<String>,
    pub ordinary: String,
    pub install: std::collections::BTreeMap<String, String>,
    pub binding: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub reserved_binding_names: Vec<String>,
    pub identifier: String,
    pub private_scripts: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Coverage {
    pub methods: Vec<String>,
    pub pause_suppression: std::collections::BTreeMap<String, bool>,
    pub projection: std::collections::BTreeMap<String, String>,
    pub withhold: Vec<String>,
}

fn default_protected_refusal() -> String {
    #[derive(Deserialize)]
    struct Refusal {
        refusal: String,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Embedded {
        protected_origins: Refusal,
    }
    serde_json::from_str::<Embedded>(crate::CATALOG)
        .expect("embedded protectedOrigins.refusal")
        .protected_origins
        .refusal
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProtectedZone {
    pub domain: String,
    pub unprotected_labels: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub credential_labels: Vec<String>,
}

fn normal_host(host: &str) -> String {
    let h = host.to_lowercase();
    match h.strip_suffix('.') {
        Some(rest) => rest.to_string(),
        None => h,
    }
}

fn under(host: &str, domain: &str) -> bool {
    host == domain
        || host
            .strip_suffix(domain)
            .is_some_and(|rest| rest.ends_with('.'))
}

impl ProtectedZone {
    pub(crate) fn protects_normal(&self, h: &str) -> bool {
        let Some(label) = h
            .strip_suffix(self.domain.as_str())
            .and_then(|rest| rest.strip_suffix('.'))
        else {
            return false;
        };
        !label.contains('.') && !self.unprotected_labels.iter().any(|l| l == label)
    }

    pub fn protects(&self, host: &str) -> bool {
        self.protects_normal(&normal_host(host))
    }
}

impl ProtectedOrigins {
    pub(crate) fn protects_normal(&self, h: &str) -> bool {
        self.hosts.iter().any(|x| x == h)
            || self.domains.iter().any(|d| under(h, d))
            || self.zones.iter().any(|z| z.protects_normal(h))
    }

    pub(crate) fn zone_ancestor(&self, h: &str) -> bool {
        self.zones.iter().any(|z| under(&z.domain, h))
    }

    pub fn protects_host(&self, host: &str) -> bool {
        self.protects_normal(&normal_host(host))
    }

    pub fn protects_site(&self, host: &str) -> bool {
        let h = normal_host(host);
        self.protects_normal(&h) || self.zone_ancestor(&h)
    }

    pub fn protects_cookie_domain(&self, domain: &str, extra_hosts: &[&str]) -> bool {
        let lower = domain.to_lowercase();
        let d = normal_host(lower.strip_prefix('.').unwrap_or(&lower));
        if d.is_empty() {
            return false;
        }
        self.protects_normal(&d)
            || self.zone_ancestor(&d)
            || self
                .domains
                .iter()
                .chain(&self.hosts)
                .map(String::as_str)
                .chain(extra_hosts.iter().copied())
                .any(|h| under(&normal_host(h), &d))
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Pref {
    pub path: Vec<String>,
    pub value: serde_json::Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub form: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct DiscardException {
    pub path: Vec<String>,
    #[serde(rename = "type")]
    pub kind: String,
    pub form: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Profiles {
    pub root: Vec<String>,
    pub snap_root: Vec<String>,
    pub legacy_root: Vec<String>,
    pub six_profile_pattern: String,
    pub name_pattern: String,
    pub six: Six,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Six {
    pub roots: SixRoots,
    pub default_name: String,
    pub default_port: u16,
    pub port_suffix: String,
    pub user_data_dir_env: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct SixRoots {
    pub macos: SixRoot,
    pub linux: SixRoot,
    pub windows: SixRoot,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct SixRoot {
    pub base: Location,
    pub path: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Launch {
    pub chromium_args: Vec<String>,
    pub headless: String,
    pub disable_features_flag: String,
    pub electron: ElectronLaunch,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ElectronLaunch {
    pub port_flag: String,
    pub min_port: u16,
    pub reserved_ports: Vec<u16>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Platforms {
    pub macos: MacOsPlatform,
    pub windows: WindowsPlatform,
    pub linux: LinuxPlatform,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct MacOsPlatform {
    pub config: Location,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct WindowsPlatform {
    pub config: Location,
    pub roots: BTreeMap<String, Location>,
    pub registry: Registry,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct LinuxPlatform {
    pub config: Location,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Location {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub home: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub absolute: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Registry {
    pub hives: Vec<String>,
    pub start_menu_internet: Vec<String>,
    pub open_command: String,
    pub app_paths: String,
    pub app_path_names: Vec<String>,
}

impl Catalog {
    pub fn parse(text: &str) -> Result<Catalog, serde_json::Error> {
        serde_json::from_str(text)
    }

    pub fn browser(&self, id: &str) -> Option<&Browser> {
        self.browsers.iter().find(|b| b.id == id)
    }

    pub fn priority(&self, id: &str) -> usize {
        self.browsers
            .iter()
            .position(|b| b.id == id)
            .unwrap_or(self.browsers.len())
    }
}

pub fn catalog() -> Catalog {
    Catalog::parse(crate::CATALOG).expect("the embedded catalog.json parses")
}
