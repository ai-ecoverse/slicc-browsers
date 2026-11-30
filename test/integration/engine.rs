use serde_json::json;
use slicc_browsers::engine::{Engine, Har, Role, TargetFacts, ABI};
use slicc_browsers::{protected, CATALOG};

#[test]
fn every_protected_vector_runs_through_native_decisions() {
    let vectors = protected::vectors();
    let e = Engine::embedded()
        .unwrap()
        .with_extra_origins(&vectors.origins);
    for row in vectors.urls {
        assert_eq!(e.url(&row.url), row.protected, "{row:?}");
        assert_eq!(e.har(&row.url) == Har::Exclude, row.protected, "{row:?}");
    }
    for row in vectors.targets {
        let facts = serde_json::from_value(json!(row)).unwrap();
        assert_eq!(e.target(&facts), row.protected, "{row:?}");
    }
    for row in vectors.cookie_domains {
        assert_eq!(e.cookie_domain(&row.domain), row.protected, "{row:?}");
    }
    for row in vectors.storage_keys {
        assert_eq!(e.storage_key(&row.key), row.protected, "{row:?}");
    }
    for row in vectors.kept {
        assert_eq!(e.kept(&row.url), row.kept, "{row:?}");
    }
    for row in vectors.kept_targets {
        let facts: TargetFacts = serde_json::from_value(json!(row)).unwrap();
        assert_eq!(e.kept_target(&facts), row.kept, "{row:?}");
    }
}

#[test]
fn classes_and_custom_catalog_are_not_a_second_policy() {
    let e = Engine::embedded().unwrap();
    assert!(std::ptr::eq(e, Engine::embedded().unwrap()));
    assert_eq!(e.info().abi, ABI);
    let e = e.with_extra_origins(&["https://custom.test:3210".into()]);
    for (url, protected, role, origin) in [
        (
            "https://seven.sliccy.ai/path",
            true,
            Role::Seven,
            Some("https://seven.sliccy.ai"),
        ),
        (
            "https://seven.sliccy.ai./path",
            true,
            Role::Slicc,
            Some("https://seven.sliccy.ai"),
        ),
        (
            "blob:https://seven.sliccy.ai./path",
            true,
            Role::Slicc,
            Some("https://seven.sliccy.ai"),
        ),
        (
            "http://seven.sliccy.ai/",
            true,
            Role::Slicc,
            Some("http://seven.sliccy.ai"),
        ),
        (
            "https://vault-stage.sliccy.ai/",
            true,
            Role::Slicc,
            Some("https://vault-stage.sliccy.ai"),
        ),
        (
            "https://custom.test:3210/a",
            true,
            Role::Extra,
            Some("https://custom.test:3210"),
        ),
        (
            "about:settings",
            true,
            Role::Browser,
            Some("chrome://settings"),
        ),
        (
            "chrome-extension://a/page",
            true,
            Role::Extension,
            Some("chrome-extension://a"),
        ),
        ("file:///x", true, Role::File, None),
        ("broken", true, Role::Unparseable, None),
        ("null", false, Role::Ordinary, None),
        (
            "https://example.test",
            false,
            Role::Ordinary,
            Some("https://example.test"),
        ),
        (
            "https://ims-na1.adobelogin.com",
            false,
            Role::Credential,
            Some("https://ims-na1.adobelogin.com"),
        ),
    ] {
        let class = e.url_class(url);
        assert_eq!(
            (class.protected, class.role, class.origin.as_deref()),
            (protected, role, origin),
            "{url}"
        );
    }
    let mut c: serde_json::Value = serde_json::from_str(CATALOG).unwrap();
    c["seven"]["originHostPattern"] = json!(r"^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.example$");
    c["protectedOrigins"]["domains"] = json!(["example"]);
    c["credentialOrigins"]["origins"] = json!(["https://tenant.example/path"]);
    let custom = Engine::from_catalog(&c.to_string()).unwrap();
    assert_eq!(custom.url_class("https://tenant.example").role, Role::Seven);
    assert!(custom.credential_url("http://TENANT.example.:81"));
    assert!(custom.credential_cookie_domain(".Example."));
    assert!(custom.credential_top_level_site("http://example:81/"));
    assert!(custom.credential_storage_key("https://other.test^0https://example"));
    assert!(!custom.credential_storage_key("https://example^1https://example"));
    assert_eq!(custom.credential_hosts(), ["tenant.example"]);
    assert!(!custom.credential_refusal().is_empty());
    assert!(!custom.url_read_only("not parseable"));
    assert!(custom.unparseable("not parseable"));
    assert!(custom.extension_frame("chrome-extension://a/"));
    assert_ne!(custom.info().digest, e.info().digest);
    assert!(Engine::from_catalog("{}").is_err());
    c["seven"]["originHostPattern"] = json!("(");
    assert!(Engine::from_catalog(&c.to_string()).is_err());
}
