use serde::Deserialize;
use serde_json::{json, value::RawValue, Value};
use slicc_browsers::engine::{Engine, TargetFacts, ABI};
use std::cell::RefCell;

thread_local! {
    static ENGINE: RefCell<Option<Engine>> = const { RefCell::new(None) };
    static BUFFERS: RefCell<Vec<Box<[u8]>>> = const { RefCell::new(Vec::new()) };
}

#[no_mangle]
pub extern "C" fn engine_abi() -> u32 {
    ABI
}

fn address(bytes: &[u8]) -> u32 {
    bytes.as_ptr() as usize as u32
}

fn store(mut bytes: Box<[u8]>) -> u32 {
    let ptr = bytes.as_mut_ptr() as usize as u32;
    BUFFERS.with_borrow_mut(|buffers| buffers.push(bytes));
    ptr
}

#[no_mangle]
pub extern "C" fn engine_alloc(len: u32) -> u32 {
    store(vec![0; len as usize].into_boxed_slice())
}

#[no_mangle]
pub extern "C" fn engine_free(ptr: u32, len: u32) {
    BUFFERS.with_borrow_mut(|buffers| {
        if let Some(i) = buffers
            .iter()
            .position(|b| address(b) == ptr && b.len() == len as usize)
        {
            buffers.swap_remove(i);
        }
    });
}

fn exchange(ptr: u32, len: u32, f: impl FnOnce(&[u8]) -> Result<Value, String>) -> u64 {
    let result = BUFFERS.with_borrow(|buffers| {
        let b = buffers
            .iter()
            .find(|b| address(b) == ptr && b.len() == len as usize)
            .ok_or("invalid input buffer")?;
        f(b)
    });
    let response = match result {
        Ok(v) => json!({"ok": v}),
        Err(e) => json!({"error": e}),
    }
    .to_string()
    .into_bytes()
    .into_boxed_slice();
    let len = response.len() as u32;
    (u64::from(store(response)) << 32) | u64::from(len)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Config<'a> {
    #[serde(borrow)]
    catalog: Option<&'a RawValue>,
    #[serde(default)]
    extra_origins: Vec<String>,
}

#[no_mangle]
pub extern "C" fn engine_init(ptr: u32, len: u32) -> u64 {
    ENGINE.set(None);
    exchange(ptr, len, |bytes| {
        let config: Config = serde_json::from_slice(bytes).map_err(|e| e.to_string())?;
        let custom;
        let base = if let Some(raw) = config.catalog {
            let text;
            let catalog = if raw.get().starts_with('"') {
                text = serde_json::from_str::<String>(raw.get()).map_err(|e| e.to_string())?;
                &text
            } else {
                raw.get()
            };
            custom = Engine::from_catalog(catalog)?;
            &custom
        } else {
            Engine::embedded()?
        };
        ENGINE.set(Some(base.with_extra_origins(&config.extra_origins)));
        Ok(Value::Bool(true))
    })
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
enum Call {
    Url {
        url: String,
        #[serde(rename = "readOnly", default)]
        read_only: bool,
    },
    UrlClass {
        url: String,
    },
    Target(TargetFacts),
    Kept {
        url: String,
    },
    KeptTarget(TargetFacts),
    Unparseable {
        url: String,
    },
    CookieDomain {
        domain: String,
    },
    StorageKey {
        key: String,
    },
    ExtensionFrame {
        url: String,
    },
    CredentialUrl {
        url: String,
    },
    CredentialCookieDomain {
        domain: String,
    },
    CredentialTopLevelSite {
        url: String,
    },
    CredentialStorageKey {
        key: String,
    },
    CredentialHosts,
    CredentialRefusal,
    Har {
        url: String,
    },
    Info,
}

impl Call {
    fn run(self, e: &Engine) -> Value {
        match self {
            Self::Url { url, read_only } => json!(if read_only {
                e.url_read_only(&url)
            } else {
                e.url(&url)
            }),
            Self::UrlClass { url } => json!(e.url_class(&url)),
            Self::Target(t) => json!(e.target(&t)),
            Self::Kept { url } => json!(e.kept(&url)),
            Self::KeptTarget(t) => json!(e.kept_target(&t)),
            Self::Unparseable { url } => json!(e.unparseable(&url)),
            Self::CookieDomain { domain } => json!(e.cookie_domain(&domain)),
            Self::StorageKey { key } => json!(e.storage_key(&key)),
            Self::ExtensionFrame { url } => json!(e.extension_frame(&url)),
            Self::CredentialUrl { url } => json!(e.credential_url(&url)),
            Self::CredentialCookieDomain { domain } => json!(e.credential_cookie_domain(&domain)),
            Self::CredentialTopLevelSite { url } => json!(e.credential_top_level_site(&url)),
            Self::CredentialStorageKey { key } => json!(e.credential_storage_key(&key)),
            Self::CredentialHosts => json!(e.credential_hosts()),
            Self::CredentialRefusal => json!(e.credential_refusal()),
            Self::Har { url } => json!(e.har(&url)),
            Self::Info => json!(e.info()),
        }
    }
}

#[derive(Deserialize)]
struct Batch {
    calls: Vec<Call>,
}

#[no_mangle]
pub extern "C" fn engine_call(ptr: u32, len: u32) -> u64 {
    exchange(ptr, len, |bytes| {
        ENGINE.with_borrow(|engine| {
            let e = engine.as_ref().ok_or("engine not initialized")?;
            let v: Value = serde_json::from_slice(bytes).map_err(|e| e.to_string())?;
            if v.get("op").and_then(Value::as_str) == Some("batch") {
                let batch: Batch = serde_json::from_value(v).map_err(|e| e.to_string())?;
                Ok(Value::Array(
                    batch.calls.into_iter().map(|c| c.run(e)).collect(),
                ))
            } else {
                let call: Call = serde_json::from_value(v).map_err(|e| e.to_string())?;
                Ok(call.run(e))
            }
        })
    })
}
