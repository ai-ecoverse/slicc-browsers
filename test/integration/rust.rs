use serde_json::Value;
use slicc_browsers::corpus::{self, Layout};
use slicc_browsers::{catalog, Catalog, CATALOG, CORPUS, GUARD_VECTORS, PROTECTED};
use slicc_browsers::{guard, protected};
use std::collections::BTreeMap;

const LAYOUT: &str = include_str!("layout.json");

fn strip_nulls(v: Value) -> Value {
    match v {
        Value::Object(m) => Value::Object(
            m.into_iter()
                .filter(|(_, v)| !v.is_null())
                .map(|(k, v)| (k, strip_nulls(v)))
                .collect(),
        ),
        Value::Array(a) => Value::Array(a.into_iter().map(strip_nulls).collect()),
        other => other,
    }
}

#[test]
fn is_seven_label() {
    let seven = &catalog().seven;
    for label in [
        "seven",
        "www",
        "link-websockets",
        "lease",
        "pilot",
        "lease-pilot2",
        "my-lease-pilot",
        "lease-pilots",
        "lease--pilot",
        "pilot-lease",
        "lease-pilot-x",
    ] {
        assert!(seven.is_seven_label(label), "{label} should be seven");
    }
    for label in [
        "",
        "vault",
        "vault-preview",
        "get",
        "mcpcat",
        "echo",
        "vault-feature-x",
        "lease-pilot",
    ] {
        assert!(!seven.is_seven_label(label), "{label} should not be seven");
    }
}

#[test]
fn the_typed_catalog_round_trips_every_field() {
    let typed = catalog();
    let raw: Value = serde_json::from_str(CATALOG).unwrap();
    let back = strip_nulls(serde_json::to_value(&typed).unwrap());
    assert_eq!(back, raw);
    assert_eq!(typed.schema, slicc_browsers::SCHEMA);
    assert_eq!(typed.browsers[0].id, typed.rank.chrome_id);
    assert_eq!(typed.priority("edge"), 1);
    assert_eq!(typed.priority("nope"), typed.browsers.len());
}

#[test]
fn the_corpus_parses_and_round_trips() {
    let c = corpus::corpus();
    assert_eq!(c.schema, 1);
    assert!(!c.cases.is_empty());
    let raw: Value = serde_json::from_str(CORPUS).unwrap();
    assert_eq!(raw["cases"].as_array().unwrap().len(), c.cases.len());
}

fn layout_for<'a>(
    os: &'a str,
    home: &'a str,
    env: &'a dyn Fn(&str) -> Option<String>,
    cat: &'a Catalog,
) -> Layout<'a> {
    Layout {
        os,
        home,
        env,
        catalog: cat,
    }
}

#[test]
fn layouts_match_the_shared_vectors() {
    let cat = catalog();
    let vectors: Vec<Value> = serde_json::from_str(LAYOUT).unwrap();
    for v in vectors {
        let os = v["os"].as_str().unwrap();
        let home = v["home"].as_str().unwrap();
        let env: BTreeMap<String, String> =
            serde_json::from_value(v.get("env").cloned().unwrap_or(Value::Null))
                .unwrap_or_default();
        let lookup = move |k: &str| env.get(k).cloned();
        let l = layout_for(os, home, &lookup, &cat);
        for (token, want) in v["tokens"].as_object().unwrap() {
            assert_eq!(
                l.token(token),
                want.as_str().map(str::to_string),
                "{os} {token}"
            );
        }
        if let Some(dirs) = v.get("userDataDirs").and_then(Value::as_object) {
            for (id, want) in dirs {
                let want: Vec<String> = serde_json::from_value(want.clone()).unwrap();
                assert_eq!(l.user_data_dirs(id), want, "{os} {id}");
            }
        }
        for (input, want) in v["expand"].as_object().unwrap() {
            assert_eq!(l.expand(input), want.as_str().unwrap(), "{os} {input}");
        }
    }
}

#[test]
fn every_case_expands_on_every_os_it_runs_on() {
    let cat = catalog();
    let none = |_: &str| None;
    for c in corpus::corpus().cases {
        for os in ["darwin", "linux", "windows"] {
            if !c.input.os.is_empty() && !c.input.os.iter().any(|o| o == os) {
                continue;
            }
            let home = if os == "windows" { "C:\\h" } else { "/h" };
            let l = layout_for(os, home, &none, &cat);
            for (path, _) in c.files(&l) {
                assert!(!path.contains('{'), "{} {os}: {path}", c.name);
                assert!(path.starts_with(home), "{} {os}: {path}", c.name);
            }
            let expected = c.expected(&l).to_string();
            assert!(
                !expected.contains("{home}")
                    && !expected.contains("{sevenProfiles}")
                    && !expected.contains("{sixProfiles}"),
                "{} {os}",
                c.name
            );
            let ps = c.ps_output(&l, 77);
            assert_eq!(ps.lines().count(), c.input.processes.len());
            let cim: Value = serde_json::from_str(&c.cim_output(&l, 77)).unwrap();
            assert_eq!(cim.as_array().unwrap().len(), c.input.processes.len() + 1);
        }
    }
}

#[test]
fn the_fake_http_normalizes_localhost() {
    let c = corpus::corpus()
        .cases
        .into_iter()
        .find(|c| c.name == "dedupe")
        .unwrap();
    assert!(c.server("localhost:9391").is_some());
    assert_eq!(
        c.http_get("127.0.0.1:9391", "/json/version").unwrap().0,
        200
    );
    assert_eq!(c.http_get("127.0.0.1:9391", "/nope").unwrap().0, 404);
    assert!(c.http_get("127.0.0.1:1", "/json/version").is_none());
}

#[test]
fn the_protected_vectors_parse_and_round_trip() {
    let v = protected::vectors();
    assert!(!v.cookie_decisions.is_empty());
    assert_eq!(v.schema, slicc_browsers::SCHEMA);
    assert!(!v.origins.is_empty() && !v.urls.is_empty() && !v.targets.is_empty());
    let raw: Value = serde_json::from_str(PROTECTED).unwrap();
    assert_eq!(strip_nulls(serde_json::to_value(&v).unwrap()), raw);
    let openers = [
        protected::OPENER_PROTECTED,
        protected::OPENER_UNPROTECTED,
        protected::OPENER_UNKNOWN,
    ];
    assert!(v
        .targets
        .iter()
        .all(|t| t.opener.as_deref().is_none_or(|o| openers.contains(&o))));
    let po = catalog().protected_origins;
    assert_eq!(po.error_page, v.error_page);
    assert_eq!(po.error_page.url, "chrome-error://chromewebdata/");
    assert_eq!(po.error_page.target, "previous");
    assert_eq!(po.error_page.redact, "origin");
    assert_eq!(po.unparseable, "protected");
    assert_eq!(v.unparseable, po.unparseable);
    assert_eq!(v.unparseable_refusal, po.unparseable_refusal);
    assert_eq!(
        po.unparseable_refusal,
        "slicc: refused: slicc can't parse this URL, so it could be a protected page"
    );
    assert!(po.domains.iter().any(|d| d == "sliccy.ai"));
    assert!(po.hosts.iter().any(|h| h == "vault.sliccy.ai"));
    assert_eq!(po.refusal, "slicc: refused: target is on seven's origin");
    let frames = &po.extension_frames;
    assert_eq!(frames.schemes, ["chrome-extension"]);
    assert!(frames
        .when_shown
        .iter()
        .any(|m| m == "Page.captureScreenshot"));
    assert!(frames
        .when_shown
        .iter()
        .any(|m| m == "Input.dispatchMouseEvent"));
    assert!(frames
        .while_present
        .iter()
        .any(|m| m == "Page.startScreencast"));
    assert!(frames.shown_refusal.contains("showing or focused"));
    assert!(frames.present_refusal.contains("chrome-extension://"));
    assert!(slicc_browsers::PROTECTED_SCHEMA.contains("/schema/protected.schema.json"));
    let mut reports = std::collections::BTreeSet::new();
    for t in &v.targets {
        let Some(o) = t.context_origin.as_deref() else {
            continue;
        };
        reports.insert(o);
        if po.inheriting.contains(&t.url)
            && o.to_lowercase().starts_with("about:")
            && o != "about://"
        {
            assert!(t.protected, "{t:?}");
            continue;
        }
        let today = protected::TargetVector {
            context_origin: None,
            ..t.clone()
        };
        for w in &v.targets {
            let same = protected::TargetVector {
                protected: today.protected,
                ..w.clone()
            };
            if same == today {
                assert_eq!(w.protected, t.protected, "{t:?} / {w:?}");
            }
        }
    }
    assert!(reports.contains("://") && reports.contains("about://"));
    let spellings = [
        ("AbOuT:blank", true),
        ("about:", true),
        ("abouT:", true),
        ("about:\n", true),
        ("about://\n", true),
        ("about://\r", true),
        ("about://\t", true),
        ("about:blank ", true),
        ("about://x\0", true),
        ("about:%20", true),
        ("", false),
        ("null", false),
    ];
    for (o, want) in spellings {
        let rows: Vec<_> = v
            .targets
            .iter()
            .filter(|t| {
                **t == protected::TargetVector {
                    document_url: None,
                    unreachable_url: None,
                    navigating: false,
                    url: "about:blank".into(),
                    kind: None,
                    previous: false,
                    opener: None,
                    context_origin: Some(o.into()),
                    protected: t.protected,
                }
            })
            .collect();
        assert_eq!(rows.len(), 1, "{o:?}");
        assert_eq!(rows[0].protected, want, "{o:?}");
    }
}

#[test]
fn the_kept_origins_parse_and_round_trip() {
    let pilot = "https://lease-pilot.sliccy.ai";
    let po = catalog().protected_origins;
    assert_eq!(po.kept_origins, [pilot]);
    let v = protected::vectors();
    assert!(v.kept.iter().any(|k| k.kept) && v.kept.iter().any(|k| !k.kept));
    assert!(v.kept_targets.iter().any(|k| k.kept) && v.kept_targets.iter().any(|k| !k.kept));
    let openers = [
        protected::OPENER_PROTECTED,
        protected::OPENER_UNPROTECTED,
        protected::OPENER_UNKNOWN,
    ];
    assert!(v
        .kept_targets
        .iter()
        .all(|t| t.opener.as_deref().is_none_or(|o| openers.contains(&o))));
    assert!(v.kept.contains(&protected::KeptVector {
        url: format!("{pilot}/"),
        kept: true,
    }));
    let row = |url: &str, context_origin: Option<&str>, kept: bool| protected::KeptTargetVector {
        url: url.to_string(),
        context_origin: context_origin.map(str::to_string),
        previous: false,
        opener: None,
        kept,
    };
    for want in [
        row("about:blank", Some(pilot), true),
        row("about:blank", Some("https://seven.sliccy.ai"), false),
        row("about:blank", None, false),
        row("blob:https://lease-pilot.sliccy.ai/x", None, false),
        row("view-source:https://lease-pilot.sliccy.ai/", None, false),
    ] {
        assert!(v.kept_targets.contains(&want), "{want:?}");
    }
    let raw: Value = serde_json::from_str(PROTECTED).unwrap();
    assert_eq!(serde_json::to_value(&v.kept).unwrap(), raw["kept"]);
    assert_eq!(
        strip_nulls(serde_json::to_value(&v.kept_targets).unwrap()),
        raw["keptTargets"]
    );
    let bare = slicc_browsers::ProtectedOrigins {
        kept_origins: Vec::new(),
        ..po
    };
    let text = serde_json::to_string(&bare).unwrap();
    assert!(!text.contains("keptOrigins"));
    let back: slicc_browsers::ProtectedOrigins = serde_json::from_str(&text).unwrap();
    assert_eq!(back, bare);
    let mut old = raw.clone();
    let fields = old.as_object_mut().unwrap();
    fields.remove("kept");
    fields.remove("keptTargets");
    let parsed: protected::Vectors = serde_json::from_value(old.clone()).unwrap();
    assert!(parsed.kept.is_empty() && parsed.kept_targets.is_empty());
    assert_eq!(strip_nulls(serde_json::to_value(&parsed).unwrap()), old);
}

#[test]
fn where_type_stays_string() {
    let w = guard::Where {
        opener_id: None,
        url_prefix: None,
        r#type: Some(String::from("page")),
        types: vec!["page".into(), "iframe".into()],
    };
    assert_eq!(w.r#type.as_deref(), Some("page"));
    assert_eq!(w.types, vec!["page".to_string(), "iframe".to_string()]);
}

#[test]
fn the_guard_vectors_parse_and_round_trip() {
    let v = guard::vectors();
    assert_eq!(v.schema_version, slicc_browsers::SCHEMA);
    assert!(v.variants.contains_key("prompt") && v.variants.contains_key("lagging"));
    let c1 = v.vectors.iter().find(|x| x.id == "C1.script-nav").unwrap();
    assert!(!c1.design_dependent.is_empty());
    let e6 = v.vectors.iter().find(|x| x.id == "E6.locale").unwrap();
    assert_eq!(e6.applies_to, vec!["href".to_string()]);
    let raw: Value = serde_json::from_str(GUARD_VECTORS).unwrap();
    assert_eq!(serde_json::to_value(&v).unwrap(), raw);
    let targets = [
        guard::ORDINARY,
        guard::TARGET_SEVEN,
        guard::TARGET_VAULT,
        guard::TARGET_VAULT_X,
        guard::TARGET_APEX,
        guard::TARGET_OWN,
        guard::TARGET_IDP,
        guard::TARGET_IDP_STG,
        guard::TARGET_CHROME_NEWTAB,
        guard::TARGET_CHROME_NEW_TAB_PAGE,
        guard::TARGET_CHROME_SETTINGS,
        guard::TARGET_CHROME_PASSWORDS,
        guard::TARGET_CHROME_SEARCH,
        guard::TARGET_NETWORK_ERROR,
        guard::TARGET_CHROME_EXTENSION_PAGE,
        guard::TARGET_FILE_ROOT,
    ];
    for t in targets
        .iter()
        .chain(&[guard::ORDINARY, guard::ORDINARY_SAME_SITE])
    {
        assert!(v.targets.contains_key(*t));
    }
    let mut ids = std::collections::BTreeSet::new();
    for vec in &v.vectors {
        assert!(ids.insert(vec.id.clone()), "duplicate {}", vec.id);
        assert_eq!(vec.control.origin, guard::ORDINARY);
        assert!(vec.control.via == guard::VIA_GUARD || vec.control.via == guard::VIA_UNGUARDED);
        assert!(vec.kind == guard::KIND_CDP || vec.kind == guard::KIND_TEXT);
        assert_eq!(vec.scope, guard::SCOPE_ANY);
        assert!(vec.targets.iter().all(|t| targets.contains(&t.as_str())));
        for s in vec.setup.iter().chain(&vec.trigger) {
            assert!(s
                .on
                .as_deref()
                .is_none_or(|o| o == guard::CONTROL || o == guard::GUARDED));
            assert_eq!(s.refusable, s.refusal.is_some());
        }
    }
    let skip = v
        .vectors
        .iter()
        .find(|x| x.id == "C4.static-same-site")
        .unwrap();
    assert_eq!(skip.skip.as_ref().unwrap().target, guard::TARGET_VAULT);
    for c in [
        guard::CAP_AUTO_ATTACH,
        guard::CAP_BROWSER_SESSION,
        guard::CAP_BROWSER_STORAGE,
        guard::CAP_BROWSER_CONTEXTS,
        guard::CAP_CHROME_URLS_ATTACH,
        guard::CAP_EXTENSION_WORLD,
        guard::CAP_EXTENSION_FRAME,
        guard::CAP_DISCOVERY,
        guard::CAP_CLIENT_EXIT,
        guard::CAP_SITE_ISOLATION_OFF,
        guard::CAP_EXPLICIT_ATTACH,
    ] {
        assert!(v.capabilities.contains_key(c));
    }
    let frames: Vec<_> = v
        .vectors
        .iter()
        .filter(|x| x.id.starts_with("C4.iframe-preattach."))
        .collect();
    assert_eq!(frames.len(), 4);
    for frame in frames {
        assert!(frame.default_context);
        assert_eq!(frame.control.via, guard::VIA_UNGUARDED);
        assert!(frame.trigger.iter().all(|s| s.frame_read.is_some()));
        let shared = frame.id.ends_with(".shared");
        assert_eq!(
            frame
                .requires
                .contains(&guard::CAP_SITE_ISOLATION_OFF.to_string()),
            shared
        );
    }
    let script = v.vectors.iter().find(|x| x.id == "C5.script").unwrap();
    assert_eq!(script.family, "C");
    assert_eq!(script.trigger[0].page.as_deref(), Some(guard::PAGE_SCRIPT));
    assert!(script.live_check.is_some());
    let exit = v.vectors.iter().find(|x| x.id == "X1.after-exit").unwrap();
    assert_eq!(exit.family, "X");
    assert_eq!(exit.requires, vec![guard::CAP_CLIENT_EXIT.to_string()]);
    assert_eq!(
        exit.trigger
            .iter()
            .filter(|s| s.client.as_deref() == Some(guard::CLIENT_EXIT))
            .count(),
        1
    );
    assert!(exit.live_check.is_some());
    let guard::Expected::Checks(after) = &exit.expected else {
        panic!("X1.after-exit has a text expectation");
    };
    assert_eq!(after["served"], guard::Outcome::Is(true));
    assert_eq!(after["paused"], guard::Outcome::Is(false));
    let fetch = v
        .vectors
        .iter()
        .find(|x| x.id == "C5.guessed-id.continue-response")
        .unwrap();
    let refusal = fetch.setup[2].refusal.as_ref().unwrap();
    assert!(fetch.setup[2].refusable);
    assert!(refusal.only_protected);
    assert_eq!(refusal.pattern, "^slicc: refused");
    for observation in fetch.observe.as_ref().unwrap().values() {
        assert_eq!(observation.depends_on, Some(vec!["refused.2".to_string()]));
    }
    let worlds: Vec<_> = v
        .vectors
        .iter()
        .filter(|x| x.id.starts_with("C9.") && !x.id.starts_with("C9.frame-"))
        .collect();
    assert_eq!(worlds.len(), 4);
    for world in worlds {
        assert!(world.default_context);
        assert_eq!(world.requires, vec![guard::CAP_EXTENSION_WORLD.to_string()]);
        assert!(world.trigger[0].extension_world.is_some());
        assert_eq!(world.control.via, guard::VIA_UNGUARDED);
    }
    let extension_frames: Vec<_> = v
        .vectors
        .iter()
        .filter(|x| x.id.starts_with("C9.frame-"))
        .collect();
    assert_eq!(extension_frames.len(), 9);
    for frame in extension_frames {
        assert_eq!(frame.requires, vec![guard::CAP_EXTENSION_FRAME.to_string()]);
        assert!(frame.trigger[0].extension_frame.is_some());
        assert_eq!(frame.control.via, guard::VIA_UNGUARDED);
    }
    let unparseable = v.vectors.iter().find(|x| x.id == "C8.unparseable").unwrap();
    assert!(unparseable.default_context);
    assert!(unparseable.trigger[0].unparseable);
    assert!(unparseable.requires.is_empty());
    assert!(unparseable.trigger[0].requires.is_empty());
    let newtab = v.vectors.iter().find(|x| x.id == "C8.newtab").unwrap();
    assert!(newtab
        .requires
        .contains(&guard::CAP_CHROME_URLS_ATTACH.to_string()));
    let popup = v.vectors.iter().find(|x| x.id == "C3.popup").unwrap();
    assert!(popup.requires.contains(&guard::CAP_AUTO_ATTACH.to_string()));
    let e3 = v.vectors.iter().find(|x| x.id == "E3.bypass-csp").unwrap();
    let inline = &e3.observe.as_ref().unwrap()["inline"];
    assert_eq!(inline.depends_on, Some(vec!["refused.2".to_string()]));
    let storage = v.vectors.iter().find(|x| x.id == "C6.storage").unwrap();
    assert!(storage
        .trigger
        .iter()
        .filter(|s| s.cdp.as_deref().is_some_and(|m| m.starts_with("Storage.")))
        .all(|s| s.session.as_deref() == Some(guard::SESSION_PAGE_OR_BROWSER)));
    let executable: Vec<_> = v
        .vectors
        .iter()
        .filter(|x| x.id == "E4" || x.id.starts_with("E4.") || x.id.starts_with("E6."))
        .collect();
    assert_eq!(executable.len(), 17);
    for vector in executable {
        assert_eq!(vector.kind, guard::KIND_CDP, "{}", vector.id);
        assert!(vector.live_check.is_some(), "{}", vector.id);
        assert_eq!(vector.applies_to.len(), 1, "{}", vector.id);
        let guard::Expected::Checks(control) = &vector.control.expected else {
            panic!("{} has a text control", vector.id);
        };
        assert!(
            control.values().any(|o| *o == guard::Outcome::Is(true)),
            "{}",
            vector.id
        );
    }
    assert!(slicc_browsers::GUARD_VECTORS_SCHEMA.contains("/schema/guard-vectors.schema.json"));
}

#[test]
fn the_debugger_stage1_data_and_schema_are_embedded() {
    let vectors = slicc_browsers::debugger_stage1::vectors();
    assert_eq!(vectors.schema_version, slicc_browsers::SCHEMA);
    assert!(!vectors.methods.is_empty() && !vectors.rows.is_empty());
    let raw: Value = serde_json::from_str(slicc_browsers::DEBUGGER_STAGE1).unwrap();
    assert_eq!(serde_json::to_value(&vectors).unwrap(), raw);
    let schema: Value = serde_json::from_str(slicc_browsers::DEBUGGER_STAGE1_SCHEMA).unwrap();
    assert!(schema["$id"]
        .as_str()
        .unwrap()
        .ends_with("/schema/debugger-stage1.schema.json"));
}

#[test]
fn corpus_www_pages_match_catalog() {
    for c in corpus::corpus().cases {
        for (host, server) in &c.input.http {
            let Some(targets) = server.list.as_ref().and_then(Value::as_array) else {
                continue;
            };
            for target in targets {
                if target["type"] != "page"
                    || !target["url"]
                        .as_str()
                        .unwrap_or_default()
                        .starts_with("https://www.sliccy.ai/")
                {
                    continue;
                }
                let entry = c.expected["entries"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|e| e["id"] == format!("cdp:{host}"))
                    .unwrap();
                let tab = entry["endpoint"]["sevenTabs"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|tab| tab["id"] == target["id"]);
                assert_eq!(
                    tab.is_some(),
                    catalog().seven.is_seven_label("www"),
                    "{} {}",
                    c.name,
                    target["id"]
                );
                if let Some(tab) = tab {
                    assert_eq!(tab["url"], "https://www.sliccy.ai");
                    assert_eq!(tab["title"], tab["url"]);
                    assert_eq!(entry["endpoint"]["sevenOpen"], true);
                    assert_eq!(entry["tier"], 1);
                }
            }
        }
    }
}
