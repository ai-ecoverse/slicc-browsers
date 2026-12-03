#[path = "../../src/origin_policy.rs"]
mod origin_policy;
use origin_policy::{DomainRole, OriginPolicy};
use serde::Deserialize;
use std::cell::RefCell;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Zone {
    domain: String,
    unprotected_labels: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Rules {
    any_schemes: Vec<String>,
    protected_schemes: Vec<String>,
    scheme_exceptions: Vec<String>,
    schemes: Vec<String>,
    domains: Vec<String>,
    hosts: Vec<String>,
    zones: Vec<Zone>,
    extra: Vec<String>,
}

thread_local! {
    static STATE: RefCell<Option<Rules>> = const { RefCell::new(None) };
    static BUFFER: RefCell<Vec<u8>> = const {RefCell::new(Vec::new())};
}

#[no_mangle]
pub extern "C" fn reserve(size: u32) -> u32 {
    BUFFER.with_borrow_mut(|b| {
        b.resize(size as usize, 0);
        b.as_ptr() as usize as u32
    })
}

#[no_mangle]
pub extern "C" fn configure() -> u32 {
    let rules = BUFFER.with_borrow(|b| serde_json::from_slice(b).ok());
    let valid = rules.is_some();
    STATE.set(rules);
    valid.into()
}

#[no_mangle]
pub extern "C" fn protected() -> u32 {
    let class = BUFFER.with_borrow(|b| {
        let [scheme, host, origin]: [&str; 3] = serde_json::from_slice(b).ok()?;
        STATE.with_borrow(|state| {
            let r = state.as_ref()?;
            let p = OriginPolicy {
                any_schemes: &r.any_schemes,
                protected_schemes: &r.protected_schemes,
                scheme_exceptions: &r.scheme_exceptions,
                schemes: &r.schemes,
                domains: &r.domains,
                hosts: &r.hosts,
                extra: &r.extra,
            };
            Some(
                p.classify(
                    scheme,
                    host,
                    origin,
                    r.zones
                        .iter()
                        .map(|z| (z.domain.as_str(), z.unprotected_labels.as_slice())),
                ),
            )
        })
    });
    (!matches!(class, Some(DomainRole::Ordinary))).into()
}
