use serde::Deserialize;
use serde_json::{json, value::RawValue, Value};
use slicc_browsers::engine::{Engine, ReadFrameFacts, TargetFacts, ABI};
use std::cell::RefCell;

#[cfg(test)]
#[path = "../../test/integration/engine-abi.rs"]
mod projection_tests;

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
        ENGINE.set(Some(base.try_with_extra_origins(&config.extra_origins)?));
        Ok(Value::Bool(true))
    })
}

fn facts<T: serde::de::DeserializeOwned>(value: Value) -> Result<T, String> {
    serde_json::from_value(value).map_err(|_| "invalid engine facts".into())
}

fn run(e: &Engine, request: Value) -> Result<Value, String> {
    let field = |key: &str| {
        request
            .get(key)
            .and_then(Value::as_str)
            .ok_or_else(|| format!("missing or invalid {key}"))
    };
    let boolean = match field("op")? {
        "url" => {
            let url = field("url")?;
            match request.get("readOnly").map(Value::as_bool) {
                None | Some(Some(false)) => e.url(url),
                Some(Some(true)) => e.url_read_only(url),
                _ => return Err("invalid readOnly".into()),
            }
        }
        "target" | "frame" => {
            let facts: ReadFrameFacts =
                serde_json::from_value(request).map_err(|e| e.to_string())?;
            e.frame(&facts)
        }
        "sealed" => e.sealed(&facts::<ReadFrameFacts>(request)?),
        "verifyErrorRoot" => field("targetId").is_ok_and(|target| {
            facts(request["expected"].clone())
                .is_ok_and(|expected| e.verify_error_root(target, &request["frame"], &expected))
        }),
        "targetClass" | "frameClass" => {
            let facts: ReadFrameFacts =
                serde_json::from_value(request).map_err(|e| e.to_string())?;
            return Ok(json!(e.frame_document_class(&facts)));
        }
        "keptTarget" => {
            let facts: TargetFacts = serde_json::from_value(request).map_err(|e| e.to_string())?;
            e.kept_target(&facts)
        }
        "command" => return Ok(json!(e.command(&facts(request)?)?)),
        "event" => return Ok(json!(e.event(&facts(request)?)?)),
        "sourceEvidence" => {
            let mut envelope = request;
            if envelope.as_object().map(|o| o.len()) != Some(2) {
                return Err("invalid source evidence request".into());
            }
            let body = envelope
                .get_mut("facts")
                .ok_or("missing source evidence facts")?
                .take();
            return Ok(json!(e.source_evidence(&facts(body)?)?));
        }
        "projectSealedPayload" => {
            return Ok(json!(slicc_browsers::engine::project_sealed_payload(
                field("method")?,
                &request["params"]
            )
            .map_or(slicc_browsers::engine::Event::Drop, |params| {
                slicc_browsers::engine::Event::Rewrite { params }
            })))
        }
        "page" => return Ok(json!(e.measured_page(&facts(request)?)?)),
        "capture" => return Ok(json!(e.capture_read(&facts(request)?))),
        "reply" => return Ok(json!(e.project_reply(facts(request)?)?)),
        "urlClass" => return Ok(json!(e.url_class(field("url")?))),
        "zoneHost" => e.zone_host(field("host")?),
        "credentialHost" => e.credential_host(field("url")?),
        "inheriting" => e.inheriting(field("url")?),
        "refusal" => return Ok(json!(e.refusal(field("key")?)?)),
        "kept" => e.kept(field("url")?),
        "unparseable" => e.unparseable(field("url")?),
        "cookieDomain" => e.cookie_domain(field("domain")?),
        "storageKey" => return Ok(json!(e.storage_key(field("key")?))),
        "storageKeyClass" => return Ok(json!(e.storage_key_class(field("key")?))),
        "foreignWorld" => e.foreign_world(field("origin")?),
        "extensionFrame" => e.extension_frame(field("url")?),
        "har" => {
            let url = field("url")?;
            let h = match request.get("ownerProtected") {
                None => e.har(url),
                Some(v) if v.is_null() || v.is_boolean() => e.har_for_frame(url, v.as_bool()),
                _ => return Err("invalid owner verdict".into()),
            };
            return Ok(json!(h));
        }
        "info" => return Ok(json!(e.info())),
        _ => return Err("unknown engine op".into()),
    };
    Ok(Value::Bool(boolean))
}

#[no_mangle]
pub extern "C" fn engine_call(ptr: u32, len: u32) -> u64 {
    exchange(ptr, len, |bytes| {
        ENGINE.with_borrow(|engine| {
            let e = engine.as_ref().ok_or("engine not initialized")?;
            let mut v: Value = serde_json::from_slice(bytes).map_err(|e| e.to_string())?;
            if v.get("op").and_then(Value::as_str) == Some("batch") {
                let calls = v
                    .get_mut("calls")
                    .and_then(Value::as_array_mut)
                    .ok_or("invalid batch calls")?;
                calls
                    .drain(..)
                    .map(|c| run(e, c))
                    .collect::<Result<Vec<_>, _>>()
                    .map(Value::Array)
            } else {
                run(e, v)
            }
        })
    })
}
