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
        "ntfy2",
        "ntfy-x",
        "xntfy",
        "ntf",
        "main--ntfy",
        "ntfy--seven",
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
        "ntfy",
    ] {
        assert!(!seven.is_seven_label(label), "{label} should not be seven");
    }
}

#[test]
fn the_typed_catalog_round_trips_every_field() {
    let typed = catalog();
    let raw: Value = serde_json::from_str(CATALOG).unwrap();
    let scoped: slicc_browsers::CatalogWithCommandScope =
        serde_json::from_value(raw.clone()).unwrap();
    let slicc_browsers::Catalog {
        schema,
        min_chromium_major,
        browsers,
        electron,
        rank,
        discovery,
        seven,
        protected_origins,
        credential_origins,
        refusals,
        profiles,
        launch,
        platforms,
    } = typed.clone();
    assert_eq!(
        scoped.catalog,
        slicc_browsers::Catalog {
            schema,
            min_chromium_major,
            browsers,
            electron,
            rank,
            discovery,
            seven,
            protected_origins,
            credential_origins,
            refusals,
            profiles,
            launch,
            platforms
        }
    );
    let back = strip_nulls(serde_json::to_value(&scoped).unwrap());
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
    assert_eq!(v.schema, slicc_browsers::SCHEMA);
    assert!(!v.origins.is_empty() && !v.urls.is_empty() && !v.targets.is_empty());
    let raw: Value = serde_json::from_str(PROTECTED).unwrap();
    let all: protected::VectorsWithConfigErrors = serde_json::from_value(raw.clone()).unwrap();
    assert_eq!(all.vectors, v);
    assert!(!all.config_errors.is_empty());
    assert_eq!(strip_nulls(serde_json::to_value(all).unwrap()), raw);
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
    assert_eq!(po.error_page.target, "ownOrigin");
    assert_eq!(po.error_page.redact, "origin");
    assert_eq!(po.unparseable, "protected");
    assert_eq!(v.unparseable, po.unparseable);
    assert_eq!(v.unparseable_refusal, po.unparseable_refusal);
    assert_eq!(
        po.unparseable_refusal,
        "slicc: refused: slicc can't parse this URL, so it could be a protected page"
    );
    assert!(po.domains.is_empty());
    assert!(po.hosts.iter().any(|h| h == "vault.sliccy.ai"));
    assert_eq!(po.zones.len(), 1);
    assert_eq!(po.zones[0].domain, "sliccy.ai");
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
        if po.inheriting.contains(&t.url) && o.to_ascii_lowercase().starts_with("about:") {
            assert!(!t.protected, "{t:?}");
        }
    }
    assert!(reports.contains("://") && reports.contains("about://"));
    let spellings = [
        ("AbOuT:blank", false),
        ("about:", false),
        ("abouT:", false),
        ("about:\n", false),
        ("about://\n", false),
        ("about://\r", false),
        ("about://\t", false),
        ("about:blank ", false),
        ("about://x\0", false),
        ("about:%20", false),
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
                    security_origin: None,
                    origin_read: None,
                    sealed: None,
                    role: None,
                    origin: None,
                    protected: t.protected,
                }
            })
            .collect();
        assert_eq!(rows.len(), 1, "{o:?}");
        assert_eq!(rows[0].protected, want, "{o:?}");
    }
}

fn plain_host(url: &str) -> Option<&str> {
    let rest = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))?;
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let (authority, tail) = rest.split_at(end);
    if tail.chars().any(|c| c.is_whitespace() || c == '\\') {
        return None;
    }
    let host = match authority.rsplit_once(':') {
        Some((h, port))
            if (1..=4).contains(&port.len()) && port.bytes().all(|b| b.is_ascii_digit()) =>
        {
            h
        }
        Some(_) => return None,
        None => authority,
    };
    if !host
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
    {
        return None;
    }
    let last = host.strip_suffix('.').unwrap_or(host).rsplit('.').next()?;
    let dotted = host.contains('.');
    (dotted && last.len() >= 2 && last.bytes().all(|b| b.is_ascii_alphabetic())).then_some(host)
}

#[test]
fn the_zones_parse_and_match() {
    let po = catalog().protected_origins;
    assert_eq!(
        po.zones,
        [slicc_browsers::ProtectedZone {
            domain: "sliccy.ai".into(),
            unprotected_labels: ["get", "mcpcat", "echo", "lease-pilot"]
                .map(String::from)
                .to_vec(),
            credential_labels: vec!["ntfy".into()],
        }]
    );
    assert!(po.domains.is_empty());
    assert_eq!(po.hosts, ["vault.sliccy.ai"]);
    let v = protected::vectors();
    let extra: Vec<&str> = v
        .origins
        .iter()
        .map(|o| {
            let rest = o.split_once("://").unwrap().1;
            rest.split(':').next().unwrap()
        })
        .collect();
    for c in &v.cookie_domains {
        assert_eq!(
            po.protects_cookie_domain(&c.domain, &extra),
            c.protected,
            "{}",
            c.domain
        );
    }
    let mut n = 0;
    for u in &v.urls {
        let Some(host) = plain_host(&u.url) else {
            continue;
        };
        if u.unparseable {
            continue;
        }
        let lower = host.to_lowercase();
        if extra.contains(&lower.strip_suffix('.').unwrap_or(&lower)) {
            continue;
        }
        n += 1;
        assert_eq!(po.protects_host(host), u.protected, "{}", u.url);
    }
    assert!(n >= 50, "only {n} plain url vectors");
    let zone = &po.zones[0];
    for (host, protected) in [
        ("seven.sliccy.ai", true),
        ("MAIN--SEVEN.SLICCY.AI.", true),
        ("www.sliccy.ai", true),
        ("vault-x.sliccy.ai", true),
        (".sliccy.ai", true),
        ("ntfy.sliccy.ai", true),
        ("NTFY.SLICCY.AI.", true),
        ("x.ntfy.sliccy.ai", false),
        ("get.sliccy.ai", false),
        ("sliccy.ai", false),
        ("a.b.sliccy.ai", false),
        ("notsliccy.ai", false),
        ("sliccy.ai.example.com", false),
    ] {
        assert_eq!(zone.protects(host), protected, "{host}");
    }
    for (host, protected) in [
        ("sliccy.ai", true),
        ("ai", true),
        ("main--seven.sliccy.ai", true),
        ("vault.sliccy.ai", true),
        ("get.sliccy.ai", false),
        ("a.b.sliccy.ai", false),
        ("example.com", false),
    ] {
        assert_eq!(po.protects_site(host), protected, "{host}");
    }
    for host in [
        "main--seven.sliccy.ai..",
        "vault.sliccy.ai..",
        "sliccy.ai..",
        ".sliccy.ai..",
    ] {
        assert!(!zone.protects(host), "{host}");
        assert!(!po.protects_host(host), "{host}");
        assert!(!po.protects_site(host), "{host}");
        assert!(!po.protects_cookie_domain(host, &[]), "{host}");
    }
    let legacy = slicc_browsers::ProtectedOrigins {
        domains: vec!["example.test".into()],
        hosts: vec!["named.other.test".into()],
        ..Default::default()
    };
    for (host, site, cookie) in [
        ("named.other.test", true, true),
        ("other.test", false, true),
        ("test", false, true),
        ("x.named.other.test", false, false),
        ("a.b.example.test", true, true),
    ] {
        assert_eq!(legacy.protects_site(host), site, "{host}");
        assert_eq!(legacy.protects_cookie_domain(host, &[]), cookie, "{host}");
    }
    let bare = slicc_browsers::ProtectedOrigins {
        zones: Vec::new(),
        domains: vec!["sliccy.ai".into()],
        ..po.clone()
    };
    assert!(bare.protects_host("a.b.sliccy.ai") && !bare.protects_host("example.com"));
    let text = serde_json::to_string(&bare).unwrap();
    assert!(!text.contains("\"zones\"") && !text.contains("keptOrigins"));
    let back: slicc_browsers::ProtectedOrigins = serde_json::from_str(&text).unwrap();
    assert_eq!(back, bare);
    let raw: Value = serde_json::from_str(PROTECTED).unwrap();
    assert!(raw.get("kept").is_none() && raw.get("keptTargets").is_none());
    let plain: slicc_browsers::ProtectedZone =
        serde_json::from_str(r#"{"domain":"zone.test","unprotectedLabels":[]}"#).unwrap();
    assert!(plain.credential_labels.is_empty());
    assert!(!serde_json::to_string(&plain)
        .unwrap()
        .contains("credentialLabels"));
    assert!(serde_json::to_string(zone)
        .unwrap()
        .contains(r#""credentialLabels":["ntfy"]"#));
    assert!(!v.credential_hosts.is_empty());
}

#[test]
#[allow(deprecated)]
fn the_kept_origins_stay_optional() {
    let pilot = "https://lease-pilot.sliccy.ai";
    let po = catalog().protected_origins;
    assert!(po.kept_origins.is_empty());
    let v = protected::vectors();
    assert!(v.kept.is_empty() && v.kept_targets.is_empty());
    let listed = slicc_browsers::ProtectedOrigins {
        kept_origins: vec![pilot.to_string()],
        ..po.clone()
    };
    let text = serde_json::to_string(&listed).unwrap();
    assert!(text.contains(&format!("\"keptOrigins\":[\"{pilot}\"]")));
    let back: slicc_browsers::ProtectedOrigins = serde_json::from_str(&text).unwrap();
    assert_eq!(back, listed);
    assert!(!serde_json::to_string(&po).unwrap().contains("keptOrigins"));
    let rows = serde_json::json!({
        "kept": [{ "url": format!("{pilot}/"), "kept": true }],
        "keptTargets": [{
            "url": "about:blank",
            "contextOrigin": pilot,
            "opener": protected::OPENER_PROTECTED,
            "kept": true
        }]
    });
    let mut raw: Value = serde_json::from_str(PROTECTED).unwrap();
    raw.as_object_mut().unwrap().remove("configErrors");
    let mut old = raw.clone();
    let fields = old.as_object_mut().unwrap();
    fields.insert("kept".into(), rows["kept"].clone());
    fields.insert("keptTargets".into(), rows["keptTargets"].clone());
    let parsed: protected::Vectors = serde_json::from_value(old.clone()).unwrap();
    assert_eq!(
        parsed.kept,
        [protected::KeptVector {
            url: format!("{pilot}/"),
            kept: true,
        }]
    );
    assert_eq!(
        parsed.kept_targets,
        [protected::KeptTargetVector {
            url: "about:blank".into(),
            context_origin: Some(pilot.into()),
            previous: false,
            opener: Some(protected::OPENER_PROTECTED.into()),
            kept: true,
        }]
    );
    assert_eq!(strip_nulls(serde_json::to_value(&parsed).unwrap()), old);
    assert_eq!(strip_nulls(serde_json::to_value(&v).unwrap()), raw);
}

#[test]
#[allow(deprecated)]
fn the_apex_target_stays_unused() {
    let v = guard::vectors();
    assert_eq!(
        v.targets[guard::TARGET_APEX].host.as_deref(),
        Some("sliccy.ai")
    );
    assert_eq!(
        v.targets[guard::TARGET_PREVIEW].host.as_deref(),
        Some("main--seven.sliccy.ai")
    );
    assert!(v
        .vectors
        .iter()
        .all(|x| !x.targets.iter().any(|t| t == guard::TARGET_APEX)));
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
    let step = guard::vectors()
        .vectors
        .into_iter()
        .find(|r| r.id == "E8.scope-escape")
        .unwrap()
        .trigger
        .remove(0);
    let guard::Step {
        client,
        redirect_secret,
        unparseable,
        error_page,
        failed_read_document,
        history_lock,
        sealed_attach,
        close_protected_shape,
        protected_parent_iframes,
        credential_export,
        sign_in_hold,
        cookie_plant,
        spawn_worker,
        frame,
        probe_sessions,
        secret,
        extension_world,
        extension_frame,
        mixed_page,
        client_tools,
        frame_read,
        bfcache_restore,
        isolated_world,
        observer,
        origin,
        text,
        cdp,
        params,
        refusable,
        reuse_session,
        bind_session,
        via,
        raw_target,
        refusal,
        page,
        url,
        hops,
        from,
        context,
        expression,
        credentials,
        status,
        background,
        answer,
        children,
        r#where,
        settle,
        wait,
        paused,
        guess,
        session,
        name,
        on,
        requires,
    } = step.clone();
    let rebuilt = guard::Step {
        client,
        redirect_secret,
        unparseable,
        error_page,
        failed_read_document,
        history_lock,
        sealed_attach,
        close_protected_shape,
        protected_parent_iframes,
        credential_export,
        sign_in_hold,
        cookie_plant,
        spawn_worker,
        frame,
        probe_sessions,
        secret,
        extension_world,
        extension_frame,
        mixed_page,
        client_tools,
        frame_read,
        bfcache_restore,
        isolated_world,
        observer,
        origin,
        text,
        cdp,
        params,
        refusable,
        reuse_session,
        bind_session,
        via,
        raw_target,
        refusal,
        page,
        url,
        hops,
        from,
        context,
        expression,
        credentials,
        status,
        background,
        answer,
        children,
        r#where,
        settle,
        wait,
        paused,
        guess,
        session,
        name,
        on,
        requires,
    };
    assert_eq!(rebuilt, step);
    assert_eq!(rebuilt.observer.as_deref(), Some("command-scope"));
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
        guard::TARGET_PREVIEW,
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
        guard::CAP_SIGN_IN_MARKER,
        guard::CAP_TOUCHED_TABS_STAY_ORDINARY,
        guard::CAP_FRAMED_NETWORK_CONDITIONS,
    ] {
        assert!(v.capabilities.contains_key(c));
    }
    let gated = |cap: &[String]| {
        cap.iter()
            .any(|c| c == guard::CAP_TOUCHED_TABS_STAY_ORDINARY)
    };
    assert!(v.vectors.iter().any(|x| gated(&x.unless)));
    assert!(v.vectors.iter().any(|x| gated(&x.requires)));
    assert!(v
        .vectors
        .iter()
        .filter(|x| gated(&x.unless))
        .all(|x| !gated(&x.requires)));
    let network: Vec<_> = v
        .vectors
        .iter()
        .filter(|x| {
            x.requires
                .contains(&guard::CAP_FRAMED_NETWORK_CONDITIONS.to_string())
        })
        .map(|x| x.id.as_str())
        .collect();
    assert_eq!(network, ["E6.network-state.same-site"]);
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
    assert_eq!(executable.len(), 18);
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
