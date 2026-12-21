use serde::{Deserialize, Serialize};

pub const OPENER_PROTECTED: &str = "protected";
pub const OPENER_UNPROTECTED: &str = "unprotected";
pub const OPENER_UNKNOWN: &str = "unknown";

#[allow(deprecated)]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Vectors {
    #[serde(default)]
    pub error_page: crate::ErrorPageRule,
    pub schema: u32,
    pub unparseable: String,
    pub unparseable_refusal: String,
    pub origins: Vec<String>,
    pub urls: Vec<UrlVector>,
    pub targets: Vec<TargetVector>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub frames: Vec<TargetVector>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub zone_hosts: Vec<ZoneHostVector>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub credential_hosts: Vec<CredentialHostVector>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub foreign_worlds: Vec<ForeignWorldVector>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub inheriting_urls: Vec<InheritingUrlVector>,
    pub cookie_domains: Vec<CookieVector>,
    pub storage_keys: Vec<KeyVector>,
    #[deprecated]
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub kept: Vec<KeptVector>,
    #[deprecated]
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub kept_targets: Vec<KeptTargetVector>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigErrorVector {
    pub extra_origins: Vec<String>,
    pub error: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VectorsWithConfigErrors {
    #[serde(flatten)]
    pub vectors: Vectors,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub config_errors: Vec<ConfigErrorVector>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct UrlVector {
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub unparseable: bool,
    pub url: String,
    #[serde(default, rename = "readOnly", skip_serializing_if = "Option::is_none")]
    pub read_only: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    pub protected: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ZoneHostVector {
    pub host: String,
    pub protected: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CredentialHostVector {
    pub url: String,
    pub credential: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForeignWorldVector {
    pub origin: String,
    pub foreign: bool,
    pub extension_frame: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct InheritingUrlVector {
    pub url: String,
    pub inheriting: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct TargetVector {
    #[serde(
        default,
        rename = "originRead",
        skip_serializing_if = "Option::is_none"
    )]
    pub origin_read: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sealed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(
        default,
        rename = "securityOrigin",
        skip_serializing_if = "Option::is_none"
    )]
    pub security_origin: Option<String>,
    #[serde(
        default,
        rename = "documentURL",
        skip_serializing_if = "Option::is_none"
    )]
    pub document_url: Option<String>,
    #[serde(
        default,
        rename = "unreachableURL",
        skip_serializing_if = "Option::is_none"
    )]
    pub unreachable_url: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub navigating: bool,
    pub url: String,
    #[serde(default, rename = "type", skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub previous: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opener: Option<String>,
    #[serde(
        default,
        rename = "contextOrigin",
        skip_serializing_if = "Option::is_none"
    )]
    pub context_origin: Option<String>,
    pub protected: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
}

#[deprecated]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct KeptVector {
    pub url: String,
    pub kept: bool,
}

#[deprecated]
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct KeptTargetVector {
    pub url: String,
    #[serde(
        default,
        rename = "contextOrigin",
        skip_serializing_if = "Option::is_none"
    )]
    pub context_origin: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub previous: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opener: Option<String>,
    pub kept: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CookieVector {
    pub domain: String,
    pub protected: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct KeyVector {
    pub key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    pub protected: bool,
}

pub fn vectors() -> Vectors {
    serde_json::from_str(crate::PROTECTED).expect("the embedded protected.json parses")
}
