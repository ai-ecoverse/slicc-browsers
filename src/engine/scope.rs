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
    scope.never_forward.extend_from_slice(&base.never_forward);
    scope.never_forward.sort_unstable();
    scope.never_forward.dedup();
    Ok(scope)
}

impl Engine {
    pub(super) fn known_domain(&self, method: &str) -> bool {
        method.split_once('.').is_some_and(|(d, m)| {
            !m.is_empty() && self.command_scope.known_domains.iter().any(|x| x == d)
        })
    }

    pub(super) fn scope_refusal(&self, f: &DispatchFacts) -> Option<&'static str> {
        let m = f.method.as_str();
        let d = m.split_once('.').map(|v| v.0);
        let denied = self
            .command_scope
            .never_forward
            .iter()
            .any(|s| s == m || s.strip_suffix(".*").is_some_and(|v| Some(v) == d));
        let a = &f.addressed;
        let browser = a["level"] == "browser" && a["visibility"] == "public";
        let allowed = match m {
            "Target.attachToBrowserTarget" => browser && super::dispatch::keys(&f.params, ""),
            "Target.attachToTarget" if !browser => {
                let receipt = &a["attachTarget"];
                a["visibility"] == "public"
                    && matches!(text(a, "level"), Some("page" | "child"))
                    && text(a, "revision").is_some_and(|v| Some(v) == f.page.revision.as_deref())
                    && same(a, receipt, "revision")
                    && same(a, receipt, "sessionId")
                    && same(receipt, &f.params, "targetId")
                    && receipt["ordinary"] == true
                    && matches!(
                        text(receipt, "type"),
                        Some(
                            "page"
                                | "iframe"
                                | "worker"
                                | "service_worker"
                                | "shared_worker"
                                | "tab"
                        )
                    )
            }
            "Browser.setDownloadBehavior" | "Browser.cancelDownload" => {
                text(&f.params, "browserContextId")
                    .is_some_and(|id| text(a, "ownedBrowserContextId") == Some(id))
            }
            _ => true,
        };
        (denied || !allowed).then_some("surface.protected")
    }
}
