use super::dispatch::{same, text, DispatchFacts};
use super::Engine;
use crate::CommandScope;
use serde::Deserialize;
use std::sync::LazyLock;

#[derive(Deserialize)]
struct Shipped {
    #[serde(rename = "commandScope")]
    scope: CommandScope,
}

fn domain(s: &str) -> bool {
    s.as_bytes().first().is_some_and(u8::is_ascii_uppercase)
        && s.bytes().all(|c| c.is_ascii_alphanumeric())
}

fn pattern(s: &str) -> bool {
    s.split_once('.').is_some_and(|(d, m)| {
        domain(d)
            && (m == "*"
                || (m.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
                    && m.bytes().all(|c| c.is_ascii_alphanumeric())))
    })
}

pub(super) fn policy(custom: Option<CommandScope>) -> Result<CommandScope, String> {
    static BASE: LazyLock<Result<CommandScope, String>> = LazyLock::new(|| {
        serde_json::from_str::<Shipped>(crate::CATALOG)
            .map(|v| v.scope)
            .map_err(|e| e.to_string())
    });
    let base = BASE.as_ref().map_err(Clone::clone)?;
    let Some(mut scope) = custom else {
        return Ok(base.clone());
    };
    if !scope.known_domains.iter().all(|s| domain(s))
        || !scope.never_forward.iter().all(|s| pattern(s))
    {
        return Err("invalid commandScope".into());
    }
    scope
        .known_domains
        .retain(|d| base.known_domains.contains(d));
    scope.never_forward.extend_from_slice(&base.never_forward);
    scope.never_forward.sort_unstable();
    scope.never_forward.dedup();
    Ok(scope)
}

fn current(f: &DispatchFacts) -> bool {
    let a = &f.addressed;
    a["visibility"] == "public"
        && text(a, "connectionId").is_some()
        && a["generation"]
            .as_u64()
            .is_some_and(|n| (1..=9_007_199_254_740_991).contains(&n))
        && text(a, "revision").is_some_and(|v| Some(v) == f.page.revision.as_deref())
}
fn bound(a: &serde_json::Value, r: &serde_json::Value) -> bool {
    same(a, r, "connectionId")
        && same(a, r, "revision")
        && a["generation"] == r["generation"]
        && (same(a, r, "sessionId")
            || (a.get("sessionId").is_none() && r.get("sessionId").is_none()))
}
fn browser(f: &DispatchFacts) -> bool {
    let a = &f.addressed;
    let r = &a["browserRoute"];
    current(f)
        && a["level"] == "browser"
        && super::dispatch::keys(r, "kind live connectionId revision generation sessionId?")
        && bound(a, r)
        && r["live"] == true
        && ((r["kind"] == "root" && a.get("sessionId").is_none())
            || (r["kind"] == "session" && text(a, "sessionId").is_some()))
}
fn download(f: &DispatchFacts) -> bool {
    let p = &f.params;
    let a = &f.addressed;
    let ctx = &a["ownedContext"];
    if !browser(f)
        || !bound(a, ctx)
        || ctx["live"] != true
        || ctx["exclusive"] != true
        || !same(p, ctx, "browserContextId")
    {
        return false;
    }
    if f.method == "Browser.cancelDownload" {
        return super::dispatch::keys(p, "browserContextId guid") && same(p, ctx, "guid");
    }
    if !super::dispatch::keys(p, "browserContextId behavior downloadPath? eventsEnabled?")
        || p.get("eventsEnabled")
            .is_some_and(|v| v.as_bool() != Some(false))
    {
        return false;
    }
    match text(p, "behavior") {
        Some("deny") => p.get("downloadPath").is_none(),
        Some("allow" | "allowAndName") => {
            ctx["privateDirectoryVerified"] == true && same(p, ctx, "downloadPath")
        }
        _ => false,
    }
}
impl Engine {
    pub(super) fn known_domain(&self, method: &str) -> bool {
        method.split_once('.').is_some_and(|(d, m)| {
            !m.is_empty() && self.command_scope.known_domains.iter().any(|x| x == d)
        })
    }
    fn scoped_attach(&self, f: &DispatchFacts) -> bool {
        let a = &f.addressed;
        let r = &a["attachTarget"];
        let root = browser(f);
        let page_route = current(f)
            && a.get("browserRoute").is_none()
            && text(a, "sessionId").is_some()
            && matches!(text(a, "level"), Some("page" | "child"));
        let shape = "targetId type ordinary connectionId revision generation sessionId? frameId? loaderId? errorFrame? failedNavigation?";
        if !(root || page_route)
            || !bound(a, r)
            || !same(r, &f.params, "targetId")
            || !super::dispatch::keys(r, shape)
        {
            return false;
        }
        if r["ordinary"] == true {
            return r.get("errorFrame").is_none()
                && r.get("failedNavigation").is_none()
                && matches!(
                    text(r, "type"),
                    Some("page" | "iframe" | "worker" | "shared_worker" | "service_worker" | "tab")
                );
        }
        if !root || r["ordinary"] != false || r["type"] != "page" {
            return false;
        }
        let Ok(expected) =
            serde_json::from_value::<super::FailedNavigation>(r["failedNavigation"].clone())
        else {
            return false;
        };
        text(r, "frameId") == Some(expected.frame_id.as_str())
            && text(r, "loaderId") == Some(expected.loader_id.as_str())
            && self.url(&expected.failed_url)
            && text(r, "targetId")
                .is_some_and(|id| self.verify_error_root(id, &r["errorFrame"], &expected))
    }
    pub(super) fn scope_refusal(&self, f: &DispatchFacts) -> Option<&'static str> {
        let m = f.method.as_str();
        let d = m.split_once('.').map(|v| v.0);
        let denied = self
            .command_scope
            .never_forward
            .iter()
            .any(|s| s == m || s.strip_suffix(".*").is_some_and(|v| Some(v) == d));
        let allowed = match m {
            "Target.attachToBrowserTarget" => browser(f) && super::dispatch::keys(&f.params, ""),
            "Target.attachToTarget" => self.scoped_attach(f),
            "Browser.setDownloadBehavior" | "Browser.cancelDownload" => download(f),
            _ => true,
        };
        (denied || !allowed).then_some("surface.protected")
    }
}
