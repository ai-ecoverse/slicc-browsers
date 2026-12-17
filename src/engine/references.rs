use super::Engine;
use url::Url;

const NEUTRAL: [&str; 3] = [
    "https://a.ordinary.invalid/",
    "https://b.ordinary.invalid/",
    "http://a.ordinary.invalid/",
];

pub(super) struct Reference {
    pub protected: bool,
    pub origin: String,
    pub url: Option<Url>,
}

impl Engine {
    pub(super) fn reference(&self, value: &str, base: Option<&Url>) -> Reference {
        let [a, b, plain] = NEUTRAL.map(|n| Url::parse(n).ok().and_then(|n| n.join(value).ok()));
        let (Some(a), Some(b)) = (a, b) else {
            return Reference {
                protected: self.url_read_only(value),
                origin: String::new(),
                url: None,
            };
        };
        let candidates: Vec<Url> = match Url::parse(value) {
            Ok(url) => vec![url],
            Err(_) => match base.and_then(|base| base.join(value).ok()) {
                Some(url) => vec![url],
                None if a.host_str() == b.host_str() => {
                    [Some(a), plain].into_iter().flatten().collect()
                }
                None => Vec::new(),
            },
        };
        let hit = candidates.iter().find(|u| self.url_read_only(u.as_str()));
        let Some(url) = hit.or(candidates.first()).cloned() else {
            return Reference {
                protected: false,
                origin: String::new(),
                url: None,
            };
        };
        Reference {
            protected: hit.is_some(),
            origin: self.url_class(url.as_str()).origin.unwrap_or_default(),
            url: Some(url),
        }
    }
}
