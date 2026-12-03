pub enum DomainRole {
    Scheme,
    Site,
    Extra,
    Ordinary,
}

pub struct OriginPolicy<'a> {
    pub any_schemes: &'a [String],
    pub protected_schemes: &'a [String],
    pub scheme_exceptions: &'a [String],
    pub schemes: &'a [String],
    pub domains: &'a [String],
    pub hosts: &'a [String],
    pub extra: &'a [String],
}

impl OriginPolicy<'_> {
    pub fn classify<'a>(
        &self,
        scheme: &str,
        host: &str,
        origin: &str,
        mut zones: impl Iterator<Item = (&'a str, &'a [String])>,
    ) -> DomainRole {
        let has = |list: &[String], value: &str| list.iter().any(|s| s == value);
        if has(self.any_schemes, scheme) {
            return DomainRole::Scheme;
        }
        if has(self.protected_schemes, scheme) {
            return if self
                .scheme_exceptions
                .iter()
                .any(|s| s.split_once("://") == Some((scheme, host)))
            {
                DomainRole::Ordinary
            } else {
                DomainRole::Scheme
            };
        }
        if has(self.schemes, scheme)
            && (has(self.hosts, host)
                || self.domains.iter().any(|domain| {
                    host == domain || host.strip_suffix(domain).is_some_and(|p| p.ends_with('.'))
                })
                || zones.any(|(domain, labels)| {
                    host.strip_suffix(domain)
                        .and_then(|prefix| prefix.strip_suffix('.'))
                        .is_some_and(|label| !label.contains('.') && !has(labels, label))
                }))
        {
            return DomainRole::Site;
        }
        if !origin.is_empty() && has(self.extra, origin) {
            DomainRole::Extra
        } else {
            DomainRole::Ordinary
        }
    }
}
