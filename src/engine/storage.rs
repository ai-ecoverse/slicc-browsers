use super::{has, host, under, Engine, Role, UrlClass};
use url::{Origin, Url};

fn nonce_half(text: &str, tag: char) -> Option<u64> {
    let digits = text.strip_prefix(tag)?;
    let n = digits.parse::<u64>().ok()?;
    (digits.bytes().all(|b| b.is_ascii_digit()) && (digits == "0" || !digits.starts_with('0')))
        .then_some(n)
}

#[derive(PartialEq)]
enum StorageTuple {
    Origin,
    Site,
    Precursor,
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

    fn storage_tuple(&self, text: &str, kind: StorageTuple) -> Option<Url> {
        let scheme = text.split_once(':')?.0;
        if !matches!(scheme, "http" | "https" | "ws" | "wss" | "ftp" | "file")
            && !has(&self.rules().protected_schemes, scheme)
            && !has(&self.rules().any_schemes, scheme)
            && !has(&self.rules().extension_frames.schemes, scheme)
        {
            return None;
        }
        let (url, written) = super::parse_url(text)?;
        if written.is_some() && !matches!(self.url_class(text).role, Role::Seven | Role::Slicc) {
            return None;
        }
        let serialized = match (url.origin(), written) {
            (Origin::Tuple(..), Some(h)) => match url.port() {
                Some(port) => format!("{}://{h}:{port}", url.scheme()),
                None => format!("{}://{h}", url.scheme()),
            },
            (Origin::Tuple(..), None) => url.origin().ascii_serialization(),
            _ if url.scheme() == "file"
                && (kind != StorageTuple::Precursor || url.host().is_none()) =>
            {
                "file://".to_owned()
            }
            _ if has(&self.rules().protected_schemes, url.scheme())
                || has(&self.rules().any_schemes, url.scheme())
                || has(&self.rules().extension_frames.schemes, url.scheme()) =>
            {
                let canonical = url::Host::parse(url.host_str()?).ok()?;
                format!("{}://{canonical}", url.scheme())
            }
            _ => return None,
        };
        let serialized = if serialized.contains('*') {
            serialized.replace('*', "%2A")
        } else {
            serialized
        };
        (if kind == StorageTuple::Origin {
            text.strip_suffix('/') == Some(serialized.as_str())
        } else {
            text == serialized
        })
        .then_some(url)
    }

    fn parsed_key(&self, key: &str) -> Option<UrlClass> {
        let mut fields = key.split('^');
        let first = fields.next()?;
        self.storage_tuple(first, StorageTuple::Origin)?;
        let class = self.url_class(first);
        match (fields.next(), fields.next(), fields.next(), fields.next()) {
            (None, None, None, None) | (Some("31"), None, None, None) => Some(class),
            (Some(tag), None, None, None) => {
                let site_text = tag.strip_prefix('0')?;
                let site = self.storage_tuple(site_text, StorageTuple::Site)?;
                if (site.host().is_none() && site_text != "file://") || site.port().is_some() {
                    return None;
                }
                if class.protected {
                    return Some(class);
                }
                let mut scope = self.url_class(site_text);
                if !scope.protected {
                    let h = host(&site);
                    let rules = self.rules();
                    if has(&rules.schemes, site.scheme()) && rules.zone_ancestor(&h) {
                        scope.protected = true;
                        scope.role = Role::Slicc;
                    } else if !h.is_empty()
                        && self.extra_sites.iter().any(|(scheme, extra_host)| {
                            scheme == site.scheme() && under(extra_host, &h)
                        })
                    {
                        scope.protected = true;
                        scope.role = Role::Extra;
                    }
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
                    self.storage_tuple(p, StorageTuple::Precursor)?;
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
