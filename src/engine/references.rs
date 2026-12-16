use super::Engine;
use url::Url;

const NEUTRAL: [&str; 2] = ["https://a.ordinary.invalid/", "https://b.ordinary.invalid/"];

pub(super) struct Reference {
    pub protected: bool,
    pub origin: String,
    pub url: Option<Url>,
}

impl Engine {
    pub(super) fn reference(&self, value: &str, base: Option<&Url>) -> Reference {
        let [a, b] = NEUTRAL.map(|n| Url::parse(n).ok().and_then(|n| n.join(value).ok()));
        let (Some(a), Some(b)) = (a, b) else {
            return Reference {
                protected: self.url_read_only(value),
                origin: String::new(),
                url: None,
            };
        };
        let own = (a.host_str() == b.host_str()).then_some(a);
        let url = Url::parse(value)
            .ok()
            .or(own)
            .or_else(|| base.and_then(|base| base.join(value).ok()));
        let Some(url) = url else {
            return Reference {
                protected: false,
                origin: String::new(),
                url: None,
            };
        };
        Reference {
            protected: self.url_read_only(url.as_str()),
            origin: self.url_class(url.as_str()).origin.unwrap_or_default(),
            url: Some(url),
        }
    }
}
