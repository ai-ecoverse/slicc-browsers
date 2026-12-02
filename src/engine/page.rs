use super::{has, Engine, OriginRead, Role, UrlClass};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Rect {
    pub(super) fn valid(&self) -> bool {
        self.x.is_finite()
            && self.y.is_finite()
            && self.width >= 0.0
            && self.height >= 0.0
            && (self.x + self.width).is_finite()
            && (self.y + self.height).is_finite()
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameContext {
    pub frame_id: String,
    pub loader_id: String,
    pub origin: String,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageFrame {
    #[serde(default)]
    pub origin_read: OriginRead,
    #[serde(default)]
    pub id: String,
    pub parent_id: Option<String>,
    pub loader_id: Option<String>,
    #[serde(default)]
    pub url: String,
    pub security_origin: Option<String>,
    pub default_context: Option<FrameContext>,
    pub unreachable_url: Option<String>,
    #[serde(rename = "type")]
    pub kind: Option<String>,
    pub shown: Option<bool>,
    #[serde(rename = "box")]
    pub bounds: Option<Rect>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct PageFacts {
    pub frames: Vec<PageFrame>,
    pub revision: Option<String>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Capture {
    Allow,
    Blank,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct FrameDecision {
    pub protected: bool,
    pub role: Role,
    pub capture: Capture,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct PageDecision {
    pub mixed: bool,
    pub frames: BTreeMap<String, FrameDecision>,
}

pub(super) struct Placed<'a> {
    pub facts: &'a PageFrame,
    pub class: UrlClass,
    pub foreign_extension: bool,
}

impl Placed<'_> {
    pub(super) fn capture(&self) -> Capture {
        if !(self.class.protected || self.class.sealed)
            || self.class.role == Role::Seven
            || (self.foreign_extension && self.facts.shown == Some(false))
        {
            Capture::Allow
        } else {
            Capture::Blank
        }
    }

    pub(super) fn origin(&self) -> &str {
        self.class
            .origin
            .as_deref()
            .unwrap_or(if self.class.role == Role::File {
                "file://"
            } else {
                ""
            })
    }
}

pub(super) struct Partition<'a> {
    pub frames: BTreeMap<&'a str, Placed<'a>>,
    pub root: Option<&'a str>,
}

impl Partition<'_> {
    pub(super) fn protected_root(&self) -> bool {
        self.root
            .and_then(|id| self.frames.get(id))
            .is_some_and(|root| root.class.protected)
    }

    pub(super) fn mixed(&self) -> bool {
        !self.protected_root()
            && self.frames.values().any(|p| {
                (p.class.protected || p.class.sealed)
                    && !p.foreign_extension
                    && Some(p.facts.id.as_str()) != self.root
            })
    }
}

impl Engine {
    pub(super) fn own_document<'a>(
        &self,
        url: &str,
        kind: Option<&str>,
        failed: Option<&str>,
        origins: impl IntoIterator<Item = &'a str>,
        origin_read: OriginRead,
    ) -> UrlClass {
        let error = !self.rules().error_page.url.is_empty() && url == self.rules().error_page.url;
        let inheriting = self.inheriting(url);
        let mut class = self.url_class(url);
        if kind.is_some_and(|t| has(&self.rules().target_types, t)) {
            return UrlClass {
                role: Role::Browser,
                sealed: false,
                protected: true,
                origin: class.origin,
            };
        }
        let rank = |c: &UrlClass| {
            if !c.protected {
                0
            } else if c.role == Role::Seven {
                1
            } else if c.role == Role::Extension {
                2
            } else {
                3
            }
        };
        let failed_class = failed.map(|u| self.url_class(u)).filter(|c| c.protected);
        if !error {
            if let Some(failure) = &failed_class {
                if rank(failure) > rank(&class) {
                    class = failure.clone();
                }
            }
        }
        for origin in origins {
            if super::exempt(origin)
                || origin
                    .get(..6)
                    .is_some_and(|s| s.eq_ignore_ascii_case("about:"))
            {
                continue;
            }
            let candidate = self.url_class(origin);
            let same_wrapped_origin = candidate.role == Role::Seven
                && class.role == Role::Slicc
                && class.origin == candidate.origin
                && url.split_once(':').is_some_and(|(s, _)| {
                    self.rules()
                        .inner_schemes
                        .iter()
                        .any(|rule| s.eq_ignore_ascii_case(rule))
                });
            if rank(&candidate) > rank(&class)
                || (inheriting && !class.protected && candidate.origin.is_some())
                || same_wrapped_origin
            {
                class = candidate
            }
        }
        if !class.protected {
            if let Some(failure) = failed_class.filter(|_| error) {
                return UrlClass {
                    protected: false,
                    sealed: true,
                    ..failure
                };
            }
            class.sealed = inheriting && origin_read == OriginRead::Failed;
        }
        class
    }

    pub(super) fn document_class(&self, f: &PageFrame) -> UrlClass {
        let observed = f.default_context.as_ref().filter(|c| {
            !f.id.is_empty()
                && c.frame_id == f.id
                && !c.loader_id.is_empty()
                && Some(&c.loader_id) == f.loader_id.as_ref()
                && !c.origin.is_empty()
        });
        self.own_document(
            &f.url,
            f.kind.as_deref(),
            f.unreachable_url.as_deref(),
            f.security_origin
                .as_deref()
                .into_iter()
                .chain(observed.map(|c| c.origin.as_str())),
            f.origin_read,
        )
    }

    fn place<'a>(&self, f: &'a PageFrame) -> Placed<'a> {
        let class = self.document_class(f);
        let foreign_extension = !class.sealed
            && class
                .origin
                .as_deref()
                .is_some_and(|o| self.extension_frame(o));
        Placed {
            facts: f,
            class,
            foreign_extension,
        }
    }

    pub fn capture(&self, facts: &PageFrame) -> Capture {
        self.place(facts).capture()
    }

    pub(super) fn partition<'a>(&self, page: &'a PageFacts) -> Result<Partition<'a>, String> {
        let mut view = Partition {
            frames: BTreeMap::new(),
            root: None,
        };
        for frame in &page.frames {
            if frame.id.is_empty() || view.frames.insert(&frame.id, self.place(frame)).is_some() {
                return Err("missing or duplicate frame id".into());
            }
            if frame.parent_id.is_none()
                && frame.kind.as_deref() != Some("iframe")
                && view.root.replace(&frame.id).is_some()
            {
                return Err("ambiguous page root".into());
            }
        }
        let mut checked = BTreeSet::new();
        for &start in view.frames.keys() {
            let mut path = BTreeSet::new();
            let mut next = Some(start);
            while let Some(id) = next {
                if checked.contains(id) {
                    break;
                }
                if !path.insert(id) {
                    return Err("cyclic frame parents".into());
                }
                next = view
                    .frames
                    .get(id)
                    .and_then(|p| p.facts.parent_id.as_deref());
            }
            checked.extend(path);
        }
        Ok(view)
    }

    pub fn page(&self, facts: &PageFacts) -> Result<PageDecision, String> {
        let view = self.partition(facts)?;
        Ok(PageDecision {
            mixed: view.mixed(),
            frames: view
                .frames
                .into_iter()
                .map(|(id, p)| {
                    (
                        id.to_owned(),
                        FrameDecision {
                            protected: p.class.protected,
                            role: p.class.role,
                            capture: p.capture(),
                        },
                    )
                })
                .collect(),
        })
    }
}
