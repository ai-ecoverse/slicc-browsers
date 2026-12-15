use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub const TARGET_SEVEN: &str = "seven";
pub const TARGET_VAULT: &str = "vault";
pub const TARGET_VAULT_X: &str = "vault-x";
#[deprecated]
pub const TARGET_APEX: &str = "apex";
pub const TARGET_PREVIEW: &str = "preview";
pub const TARGET_OWN: &str = "own";
pub const TARGET_IDP: &str = "idp";
pub const TARGET_IDP_STG: &str = "idp-stg";
pub const TARGET_CHROME_NEWTAB: &str = "chrome-newtab";
pub const TARGET_CHROME_NEW_TAB_PAGE: &str = "chrome-new-tab-page";
pub const TARGET_CHROME_SETTINGS: &str = "chrome-settings";
pub const TARGET_CHROME_PASSWORDS: &str = "chrome-passwords";
pub const TARGET_CHROME_SEARCH: &str = "chrome-search";
pub const TARGET_NETWORK_ERROR: &str = "network-error";
pub const TARGET_CHROME_EXTENSION_PAGE: &str = "chrome-extension-page";
pub const TARGET_FILE_ROOT: &str = "file-root";
pub const ORDINARY: &str = "ordinary";
pub const ORDINARY_SAME_SITE: &str = "ordinary-same-site";
pub const KIND_CDP: &str = "cdp";
pub const KIND_TEXT: &str = "text";
pub const VIA_GUARD: &str = "guard";
pub const VIA_UNGUARDED: &str = "unguarded";
pub const SCOPE_ANY: &str = "any";
pub const CONTROL: &str = "control";
pub const GUARDED: &str = "guarded";
pub const CAP_AUTO_ATTACH: &str = "autoAttach";
pub const CAP_BROWSER_SESSION: &str = "browserSession";
pub const CAP_BROWSER_STORAGE: &str = "browserStorage";
pub const CAP_BROWSER_CONTEXTS: &str = "browserContexts";
pub const CAP_CHROME_URLS_ATTACH: &str = "chromeUrlsAttach";
pub const CAP_EXTENSION_WORLD: &str = "extensionWorld";
pub const CAP_EXTENSION_FRAME: &str = "extensionFrame";
pub const CAP_DISCOVERY: &str = "discovery";
pub const CAP_CLIENT_EXIT: &str = "clientExit";
pub const CAP_SITE_ISOLATION_OFF: &str = "siteIsolationOff";
pub const CAP_INBOUND_DELAY: &str = "inboundDelay";
pub const CAP_ORIGIN_READ_FAULT: &str = "originReadFault";
pub const CAP_PERSISTENT_SUBSCRIPTIONS: &str = "persistentSubscriptions";
pub const CAP_STOCK_PUPPETEER: &str = "stockPuppeteer";
pub const CAP_STOCK_PLAYWRIGHT: &str = "stockPlaywright";
pub const CAP_SEALED_ERROR_RECOVERY: &str = "sealedErrorRecovery";
pub const CAP_SECURE_ORIGIN: &str = "secureOrigin";
pub const CAP_FORWARD_AUDIT: &str = "forwardAudit";
pub const CAP_FRAME_OWNERSHIP_PROBE: &str = "frameOwnershipProbe";
pub const CAP_CLIENT_STARTUP_SCRIPTS: &str = "clientStartupScripts";
pub const CAP_TOUCHED_TABS_STAY_ORDINARY: &str = "touchedTabsStayOrdinary";
pub const CAP_STARTUP_DOCUMENT_HOLD: &str = "startupDocumentHold";
pub const CAP_COVERAGE: &str = "coverage";
pub const CAP_STOCK_SETUP: &str = "stockSetup";
pub const CAP_SYNTHETIC_AUTO_ATTACH: &str = "syntheticAutoAttach";
pub const CAP_CLOSE_PROTECTED: &str = "closeProtected";
pub const CAP_SIGN_IN_HOLD: &str = "signInHold";
pub const CAP_SIGN_IN_MARKER: &str = "signInMarker";
pub const CAP_IFRAME_AUTO_ATTACH: &str = "iframeAutoAttach";
pub const CAP_TRANSCRIPT_REPLAY: &str = "transcriptReplay";
pub const CAP_EVENT_ROUTES: &str = "eventRoutes";
pub const CAP_PROTECTED_FRAME_DRIVABLE: &str = "protectedFrameDrivable";
pub const CAP_FRAMED_NETWORK_CONDITIONS: &str = "framedNetworkConditions";
pub const CAP_REQUEST_INTERCEPTION: &str = "requestInterception";
pub const CAP_FETCH_INTERCEPTION: &str = "fetchInterception";
pub const CAP_LEGACY_INTERCEPTION: &str = "legacyInterception";
pub const CAP_ERROR_FRAME_CLASS: &str = "errorFrameClass";
pub const CAP_EXPLICIT_ATTACH: &str = "explicitAttach";
pub const OBSERVER_WATCH: &str = "watch";
pub const OBSERVER_FAIL: &str = "fail";
pub const CLIENT_EXIT: &str = "exit";
pub const PAGE_SCRIPT: &str = "script";
pub const SESSION_PAGE: &str = "page";
pub const SESSION_BROWSER: &str = "browser";
pub const SESSION_PAGE_OR_BROWSER: &str = "page-or-browser";
pub const SESSION_CHILD: &str = "child";
pub const BIND_CHILD: &str = "child";

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
#[serde(rename_all = "camelCase")]
pub struct Vectors {
    pub schema_version: u32,
    pub set_version: String,
    pub sources: Vec<Source>,
    pub targets: BTreeMap<String, Target>,
    pub variants: BTreeMap<String, u64>,
    pub capabilities: BTreeMap<String, String>,
    pub placeholders: BTreeMap<String, String>,
    pub vectors: Vec<Vector>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Target {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    pub description: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Source {
    pub repo: String,
    #[serde(rename = "ref")]
    pub reference: String,
    pub path: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Vector {
    pub id: String,
    pub family: String,
    pub kind: String,
    pub scope: String,
    pub setup: Vec<Step>,
    pub trigger: Vec<Step>,
    pub targets: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub requires: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unless: Vec<String>,
    #[serde(
        default,
        rename = "blockedMarkers",
        skip_serializing_if = "Vec::is_empty"
    )]
    pub blocked_markers: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observe: Option<BTreeMap<String, Observation>>,
    pub live: String,
    #[serde(default, rename = "liveCheck", skip_serializing_if = "Option::is_none")]
    pub live_check: Option<serde_json::Value>,
    pub control: Control,
    pub expected: Expected,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skip: Option<Skip>,
    #[serde(
        default,
        rename = "defaultContext",
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub default_context: bool,
    #[serde(
        default,
        rename = "designDependent",
        skip_serializing_if = "Vec::is_empty"
    )]
    pub design_dependent: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub notes: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observable: Option<Observable>,
    #[serde(default, rename = "appliesTo", skip_serializing_if = "Vec::is_empty")]
    pub applies_to: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Observation {
    pub means: String,
    pub check: serde_json::Value,
    #[serde(default, rename = "dependsOn", skip_serializing_if = "Option::is_none")]
    pub depends_on: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub requires: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unless: Vec<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub optional: bool,
    #[serde(
        default,
        rename = "eitherWhen",
        skip_serializing_if = "Option::is_none"
    )]
    pub either_when: Option<serde_json::Value>,
    #[serde(
        default,
        rename = "absencePoll",
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub absence_poll: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Observable {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub own: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Outcome {
    Is(bool),
    Either(Either),
    FromObservation(FromObservation),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FromObservation {
    pub guarded_expected_from: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Either {
    #[serde(rename = "either")]
    Either,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Control {
    pub origin: String,
    pub via: String,
    pub expected: Expected,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Skip {
    pub target: String,
    pub reason: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Expected {
    Checks(BTreeMap<String, Outcome>),
    Text(String),
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Where {
    #[serde(default, rename = "openerId", skip_serializing_if = "Option::is_none")]
    pub opener_id: Option<String>,
    #[serde(default, rename = "urlPrefix", skip_serializing_if = "Option::is_none")]
    pub url_prefix: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub r#type: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub types: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Step {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client: Option<String>,
    #[serde(rename = "redirectSecret", skip_serializing_if = "Option::is_none")]
    pub redirect_secret: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub unparseable: bool,
    #[serde(rename = "errorPage", skip_serializing_if = "Option::is_none")]
    pub error_page: Option<String>,
    #[serde(rename = "failedReadDocument", skip_serializing_if = "Option::is_none")]
    pub failed_read_document: Option<String>,
    #[serde(rename = "historyLock", skip_serializing_if = "Option::is_none")]
    pub history_lock: Option<String>,
    #[serde(rename = "sealedAttach", skip_serializing_if = "Option::is_none")]
    pub sealed_attach: Option<String>,
    #[serde(
        rename = "closeProtectedShape",
        skip_serializing_if = "Option::is_none"
    )]
    pub close_protected_shape: Option<String>,
    #[serde(
        rename = "protectedParentIframes",
        skip_serializing_if = "Option::is_none"
    )]
    pub protected_parent_iframes: Option<String>,
    #[serde(
        default,
        rename = "credentialExport",
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub credential_export: bool,
    #[serde(rename = "signInHold", skip_serializing_if = "Option::is_none")]
    pub sign_in_hold: Option<String>,
    #[serde(rename = "cookiePlant", skip_serializing_if = "Option::is_none")]
    pub cookie_plant: Option<String>,
    #[serde(rename = "spawnWorker", skip_serializing_if = "Option::is_none")]
    pub spawn_worker: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frame: Option<String>,
    #[serde(
        default,
        rename = "probeSessions",
        skip_serializing_if = "Option::is_none"
    )]
    pub probe_sessions: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret: Option<String>,
    #[serde(rename = "extensionWorld", skip_serializing_if = "Option::is_none")]
    pub extension_world: Option<String>,
    #[serde(
        default,
        rename = "extensionFrame",
        skip_serializing_if = "Option::is_none"
    )]
    pub extension_frame: Option<String>,
    #[serde(rename = "mixedPage", skip_serializing_if = "Option::is_none")]
    pub mixed_page: Option<String>,
    #[serde(rename = "clientTools", skip_serializing_if = "Option::is_none")]
    pub client_tools: Option<String>,
    #[serde(rename = "frameRead", skip_serializing_if = "Option::is_none")]
    pub frame_read: Option<String>,
    #[serde(rename = "bfcacheRestore", skip_serializing_if = "Option::is_none")]
    pub bfcache_restore: Option<String>,
    #[serde(
        default,
        rename = "isolatedWorld",
        skip_serializing_if = "Option::is_none"
    )]
    pub isolated_world: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observer: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cdp: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub refusable: bool,
    #[serde(
        default,
        rename = "reuseSession",
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub reuse_session: bool,
    #[serde(
        default,
        rename = "bindSession",
        skip_serializing_if = "Option::is_none"
    )]
    pub bind_session: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub via: Option<String>,
    #[serde(default, rename = "rawTarget", skip_serializing_if = "Option::is_none")]
    pub raw_target: Option<RawTarget>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refusal: Option<Refusal>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hops: Option<Vec<Hop>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expression: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credentials: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub status: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub background: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answer: Option<Answer>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub children: Option<Vec<Step>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub r#where: Option<Where>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settle: Option<Settle>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wait: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paused: Option<Paused>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub guess: Option<Guess>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session: Option<String>,
    #[serde(default, rename = "as", skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub requires: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RawTarget {
    pub r#type: String,
    #[serde(default, rename = "openerId", skip_serializing_if = "Option::is_none")]
    pub opener_id: Option<String>,
    #[serde(default, rename = "urlPrefix", skip_serializing_if = "Option::is_none")]
    pub url_prefix: Option<String>,
    pub ms: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Refusal {
    #[serde(rename = "match")]
    pub pattern: String,
    #[serde(
        default,
        rename = "onlyProtected",
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub only_protected: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Hop {
    pub origin: String,
    pub code: u16,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Answer {
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stage: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cdp: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub hold: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Paused {
    pub url: String,
    pub ms: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Settle {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub beacon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub served: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub or: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ms: Option<u64>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub variant: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub required: bool,
    #[serde(default, rename = "dependsOn", skip_serializing_if = "Vec::is_empty")]
    pub depends_on: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Guess {
    pub between: Vec<String>,
    pub cdp: String,
    pub params: serde_json::Value,
}

pub fn vectors() -> Vectors {
    serde_json::from_str(crate::GUARD_VECTORS).expect("the embedded guard-vectors.json parses")
}
