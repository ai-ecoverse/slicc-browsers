use super::{has, Engine, Role, UrlClass};
use url::{Origin, Url};

fn nonce_half(text: &str, tag: char) -> Option<u64> {
    let digits = text.strip_prefix(tag)?;
    let n = digits.parse::<u64>().ok()?;
    (digits.bytes().all(|b| b.is_ascii_digit()) && (digits == "0" || !digits.starts_with('0')))
        .then_some(n)
}

const SUFFIXES: &str = include_str!("public-suffixes.txt");

fn contains_rule(rule: &str) -> bool {
    let mut list = SUFFIXES;
    while !list.is_empty() {
        let half = list.len() / 2;
        let start = list[..half].rfind('\n').map_or(0, |n| n + 1);
        let (line, after) = list[start..]
            .split_once('\n')
            .unwrap_or((&list[start..], ""));
        match line.cmp(rule) {
            std::cmp::Ordering::Equal => return true,
            std::cmp::Ordering::Less => list = after,
            std::cmp::Ordering::Greater => list = &list[..start],
        }
    }
    false
}

fn site_host(url: &Url) -> &str {
    let host = url.host_str().unwrap_or_default();
    if !matches!(url.host(), Some(url::Host::Domain(_)))
        || !matches!(url.origin(), Origin::Tuple(..))
    {
        return host;
    }
    let bare = host.strip_suffix('.').unwrap_or(host);
    let mut start = 0;
    let mut previous = 0;
    loop {
        let current = &bare[start..];
        if contains_rule(&format!("!{current}")) {
            return &host[start..];
        }
        let next = current.find('.').map(|i| start + i + 1);
        if contains_rule(current)
            || next.is_some_and(|i| contains_rule(&format!("*.{}", &bare[i..])))
        {
            return &host[previous..];
        }
        let Some(i) = next else {
            return &host[previous..];
        };
        previous = start;
        start = i;
    }
}

impl Engine {
    pub(super) fn protected_storage_carrier(
        &self,
        method: &str,
        params: &serde_json::Value,
    ) -> bool {
        if !matches!(
            method.split_once('.').map(|v| v.0),
            Some(
                "Storage"
                    | "DOMStorage"
                    | "FileSystem"
                    | "IndexedDB"
                    | "CacheStorage"
                    | "DOM"
                    | "Page"
                    | "ServiceWorker"
            )
        ) {
            return false;
        }
        let mut values = vec![params];
        while let Some(v) = values.pop() {
            match v {
                serde_json::Value::Object(map) => {
                    for (k, v) in map {
                        if k == "storageKey"
                            && v.as_str().is_none_or(|s| self.storage_key(s).protected)
                        {
                            return true;
                        }
                        values.push(v)
                    }
                }
                serde_json::Value::Array(items) => values.extend(items),
                _ => (),
            }
        }
        false
    }

    fn storage_tuple(&self, text: &str, slash: bool) -> Option<Url> {
        let scheme = text.split_once(':')?.0;
        if !matches!(scheme, "http" | "https" | "ws" | "wss" | "ftp" | "file")
            && !has(&self.rules().protected_schemes, scheme)
            && !has(&self.rules().any_schemes, scheme)
            && !has(&self.rules().extension_frames.schemes, scheme)
        {
            return None;
        }
        let url = Url::parse(text).ok()?;
        let serialized = match url.origin() {
            Origin::Tuple(..) => url.origin().ascii_serialization(),
            _ if url.scheme() == "file" && url.host().is_none() => "file://".to_owned(),
            _ if has(&self.rules().protected_schemes, url.scheme())
                || has(&self.rules().any_schemes, url.scheme())
                || has(&self.rules().extension_frames.schemes, url.scheme()) =>
            {
                let h = url.host_str()?;
                let canonical = url::Host::parse(h).ok()?;
                if canonical.to_string() != h {
                    return None;
                }
                format!("{}://{}", url.scheme(), h)
            }
            _ => return None,
        };
        (if slash {
            text.strip_suffix('/') == Some(serialized.as_str())
        } else {
            text == serialized
        })
        .then_some(url)
    }

    fn parsed_key(&self, key: &str) -> Option<UrlClass> {
        let mut fields = key.split('^');
        let first = fields.next()?;
        let origin = self.storage_tuple(first, true)?;
        let class = self.url_class(first);
        match (fields.next(), fields.next(), fields.next(), fields.next()) {
            (None, None, None, None) | (Some("31"), None, None, None) => Some(class),
            (Some(tag), None, None, None) => {
                let site_text = tag.strip_prefix('0')?;
                let site = self.storage_tuple(site_text, false)?;
                if site.port().is_some()
                    || site_host(&site) != site.host_str().unwrap_or_default()
                    || (site.scheme() == origin.scheme() && site_host(&origin) == site_host(&site))
                {
                    return None;
                }
                if class.protected {
                    return Some(class);
                }
                let mut scope = self.url_class(site_text);
                if self.zone_site(site_text) && !scope.protected {
                    scope.protected = true;
                    scope.role = Role::Slicc;
                }
                Some(if scope.protected { scope } else { class })
            }
            (Some(hi), Some(lo), None, None) => {
                let pair = (nonce_half(hi, '1')?, nonce_half(lo, '2')?);
                (pair != (0, 0)).then_some(class)
            }
            (Some(hi), Some(lo), Some(precursor), None) => {
                let pair = (nonce_half(hi, '4')?, nonce_half(lo, '5')?);
                let p = precursor.strip_prefix('6')?;
                if !p.is_empty() {
                    self.storage_tuple(p, false)?;
                }
                (pair != (0, 0)).then_some(class)
            }
            _ => None,
        }
    }

    pub fn storage_key_class(&self, key: &str) -> UrlClass {
        self.parsed_key(key).unwrap_or(UrlClass {
            protected: true,
            role: Role::Unparseable,
            origin: None,
        })
    }
}
