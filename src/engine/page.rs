use super::{has, DocumentClass, DocumentEvidence, Engine, OriginRead, Role, UrlClass};
use serde::{Deserialize, Serialize};
use serde_json::Value;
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

impl PageFrame {
    pub fn new(id: impl Into<String>, url: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            url: url.into(),
            ..Self::default()
        }
    }
    pub fn with_origin_read(self, origin_read: OriginRead) -> ReadPageFrame {
        ReadPageFrame {
            frame: self,
            origin_read,
        }
    }
}
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadPageFrame {
    #[serde(flatten)]
    pub frame: PageFrame,
    #[serde(default)]
    pub origin_read: OriginRead,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeasuredFrame {
    #[serde(flatten)]
    pub frame: PageFrame,
    pub document_box: Option<Rect>,
    #[serde(default)]
    pub origin_read: OriginRead,
    #[serde(default)]
    pub initial_document: bool,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MappedFrame {
    #[serde(flatten)]
    pub measured: MeasuredFrame,
    #[serde(
        default,
        deserialize_with = "super::present_fact",
        skip_serializing_if = "Option::is_none"
    )]
    pub target_id: Option<String>,
}

impl From<MeasuredFrame> for MappedFrame {
    fn from(measured: MeasuredFrame) -> Self {
        Self {
            measured,
            target_id: None,
        }
    }
}

impl From<PageFrame> for MeasuredFrame {
    fn from(frame: PageFrame) -> Self {
        Self {
            frame,
            document_box: None,
            origin_read: OriginRead::None,
            initial_document: false,
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Viewport {
    pub width: f64,
    pub height: f64,
    pub device_scale_factor: f64,
    pub page_scale_factor: Option<f64>,
    pub offset_x: Option<f64>,
    pub offset_y: Option<f64>,
    pub offset_top: Option<f64>,
    pub scroll_offset_x: Option<f64>,
    pub scroll_offset_y: Option<f64>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct PageFacts {
    pub frames: Vec<PageFrame>,
    pub revision: Option<String>,
}

impl PageFacts {
    pub fn new(frames: Vec<PageFrame>) -> Self {
        Self {
            frames,
            revision: None,
        }
    }
}
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct ReadPageFacts {
    pub frames: Vec<ReadPageFrame>,
    pub revision: Option<String>,
}
impl From<PageFacts> for ReadPageFacts {
    fn from(p: PageFacts) -> Self {
        Self {
            frames: p
                .frames
                .into_iter()
                .map(|f| f.with_origin_read(OriginRead::None))
                .collect(),
            revision: p.revision,
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct PageEnvelope<F> {
    #[serde(default)]
    pub evidence: Vec<DocumentEvidence>,
    #[serde(rename = "protectedGeneration")]
    pub protected_generation: Option<u64>,
    pub viewport: Option<Viewport>,
    pub frames: Vec<F>,
    pub revision: Option<String>,
}

pub type MeasuredPage = PageEnvelope<MeasuredFrame>;
pub type MappedPage = PageEnvelope<MappedFrame>;

impl From<MeasuredPage> for MappedPage {
    fn from(p: MeasuredPage) -> Self {
        Self {
            evidence: p.evidence,
            protected_generation: p.protected_generation,
            viewport: p.viewport,
            frames: p.frames.into_iter().map(Into::into).collect(),
            revision: p.revision,
        }
    }
}

impl From<PageFacts> for MeasuredPage {
    fn from(page: PageFacts) -> Self {
        Self {
            frames: page.frames.into_iter().map(Into::into).collect(),
            revision: page.revision,
            ..Default::default()
        }
    }
}

impl From<ReadPageFacts> for MeasuredPage {
    fn from(page: ReadPageFacts) -> Self {
        Self {
            frames: page
                .frames
                .into_iter()
                .map(|f| MeasuredFrame {
                    frame: f.frame,
                    origin_read: f.origin_read,
                    ..Default::default()
                })
                .collect(),
            revision: page.revision,
            ..Default::default()
        }
    }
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

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct DocumentFrameDecision {
    #[serde(flatten)]
    pub frame: FrameDecision,
    pub sealed: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct DocumentPageDecision {
    pub mixed: bool,
    pub frames: BTreeMap<String, DocumentFrameDecision>,
}

impl From<DocumentPageDecision> for PageDecision {
    fn from(page: DocumentPageDecision) -> Self {
        Self {
            mixed: page.mixed,
            frames: page
                .frames
                .into_iter()
                .map(|(id, decision)| (id, decision.frame))
                .collect(),
        }
    }
}

pub(super) struct Placed<'a> {
    pub facts: &'a PageFrame,
    pub document_box: Option<&'a Rect>,
    pub target_id: Option<&'a str>,
    pub class: DocumentClass,
    pub foreign_extension: bool,
    pub failed_read: bool,
    pub failed_child: bool,
    pub unplaced_positive: bool,
    pub initial_document: bool,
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
    pub unplaced_child: bool,
    pub protected_generation: u64,
    pub viewport: Option<&'a Viewport>,
    pub frames: BTreeMap<&'a str, Placed<'a>>,
    pub root: Option<&'a str>,
}

impl Partition<'_> {
    pub(super) fn protected_root(&self) -> bool {
        self.root
            .and_then(|id| self.frames.get(id))
            .is_some_and(|root| root.class.protected)
    }

    pub(super) fn root_sealed(&self) -> bool {
        self.root
            .and_then(|id| self.frames.get(id))
            .is_some_and(|p| p.class.sealed)
    }

    pub(super) fn failed_child_present(&self) -> bool {
        self.unplaced_child || self.frames.values().any(|p| p.failed_child)
    }
    pub(super) fn below_failed_child(&self, p: &Placed<'_>) -> bool {
        let mut next = Some(p);
        while let Some(frame) = next {
            if frame.failed_child {
                return true;
            }
            next = frame
                .facts
                .parent_id
                .as_deref()
                .and_then(|id| self.frames.get(id));
        }
        false
    }
    pub(super) fn needs_projection(&self) -> bool {
        self.mixed() || self.failed_child_present()
    }
    pub(super) fn hidden_session(&self, facts: &Value) -> bool {
        facts.get("level").and_then(Value::as_str) == Some("child")
            && (facts
                .pointer("/frame/frameId")
                .and_then(Value::as_str)
                .is_some_and(|id| self.hidden_child_id(id))
                || facts
                    .get("targetId")
                    .and_then(Value::as_str)
                    .is_some_and(|id| self.covered_target(id)))
    }

    pub(super) fn hidden_child_id(&self, id: &str) -> bool {
        self.frames
            .get(id)
            .is_some_and(|p| self.below_failed_child(p))
    }

    pub(super) fn mixed(&self) -> bool {
        !self.protected_root()
            && self.frames.values().any(|p| {
                (p.class.protected || p.class.sealed)
                    && !p.foreign_extension
                    && !p.failed_child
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
    ) -> DocumentClass {
        let error = !self.rules().error_page.url.is_empty() && url == self.rules().error_page.url;
        let inheriting = self.inheriting(url);
        let mut class = self.url_class(url);
        if kind.is_some_and(|t| has(&self.rules().target_types, t)) {
            return UrlClass {
                role: Role::Browser,
                protected: true,
                origin: class.origin,
            }
            .into();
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
                return DocumentClass {
                    class: UrlClass {
                        protected: kind == Some("iframe"),
                        ..failure
                    },
                    sealed: true,
                };
            }
            if inheriting && origin_read == OriginRead::Failed {
                return DocumentClass {
                    class: UrlClass {
                        protected: kind == Some("iframe"),
                        ..class
                    },
                    sealed: true,
                };
            }
        }
        class.into()
    }

    pub(super) fn document_class(&self, f: &PageFrame, origin_read: OriginRead) -> DocumentClass {
        let observed = f.default_context.as_ref().filter(|c| {
            !f.id.is_empty()
                && c.frame_id == f.id
                && !c.loader_id.is_empty()
                && Some(&c.loader_id) == f.loader_id.as_ref()
                && !c.origin.is_empty()
        });
        self.own_document(
            &f.url,
            if f.parent_id.is_some() {
                Some("iframe")
            } else {
                f.kind.as_deref()
            },
            f.unreachable_url.as_deref(),
            f.security_origin
                .as_deref()
                .into_iter()
                .chain(observed.map(|c| c.origin.as_str())),
            origin_read,
        )
    }

    fn place<'a>(
        &self,
        f: &'a PageFrame,
        origin_read: OriginRead,
        document_box: Option<&'a Rect>,
        initial_document: bool,
        locked: bool,
    ) -> Placed<'a> {
        let mut class = self.document_class(f, origin_read);
        let failed_child = f.parent_id.is_some()
            && origin_read == OriginRead::Failed
            && self.inheriting(&f.url)
            && class.sealed;
        class.sealed |= locked && f.parent_id.is_none() && f.kind.as_deref() != Some("iframe");
        let foreign_extension = !class.sealed
            && class
                .origin
                .as_deref()
                .is_some_and(|o| self.extension_frame(o));
        Placed {
            facts: f,
            document_box,
            target_id: None,
            class,
            foreign_extension,
            failed_read: origin_read == OriginRead::Failed,
            failed_child,
            unplaced_positive: false,
            initial_document,
        }
    }

    pub fn capture(&self, facts: &PageFrame) -> Capture {
        self.place(facts, OriginRead::None, None, false, false)
            .capture()
    }

    pub fn capture_read(&self, f: &ReadPageFrame) -> Capture {
        self.place(&f.frame, f.origin_read, None, false, false)
            .capture()
    }

    pub(super) fn partition<'a>(
        &self,
        page: &'a MappedPage,
        locked: bool,
    ) -> Result<Partition<'a>, String> {
        let mut view = self.partition_frames(
            page.frames.iter().map(|mapped| {
                let m = &mapped.measured;
                (
                    &m.frame,
                    m.origin_read,
                    m.document_box.as_ref(),
                    m.initial_document,
                )
            }),
            page.viewport.as_ref(),
            locked,
        )?;
        let mut targets = BTreeSet::new();
        for f in &page.frames {
            if let Some(id) = f.target_id.as_deref() {
                if id.is_empty()
                    || !targets.insert(id)
                    || (id != f.measured.frame.id && view.frames.contains_key(id))
                {
                    return Err("ambiguous target placement".into());
                }
                if let Some(p) = view.frames.get_mut(f.measured.frame.id.as_str()) {
                    p.target_id = Some(id);
                }
            }
        }
        self.apply_evidence(page, &mut view)?;
        Ok(view)
    }

    fn partition_frames<'a>(
        &self,
        frames: impl Iterator<Item = (&'a PageFrame, OriginRead, Option<&'a Rect>, bool)>,
        viewport: Option<&'a Viewport>,
        locked: bool,
    ) -> Result<Partition<'a>, String> {
        let mut view = Partition {
            unplaced_child: false,
            protected_generation: 0,
            viewport,
            frames: BTreeMap::new(),
            root: None,
        };
        for (frame, origin_read, bounds, initial_document) in frames {
            if initial_document && frame.loader_id.as_deref().is_some_and(|s| !s.is_empty()) {
                return Err("initial document with named loader".into());
            }
            if frame.id.is_empty()
                || view
                    .frames
                    .insert(
                        &frame.id,
                        self.place(frame, origin_read, bounds, initial_document, locked),
                    )
                    .is_some()
            {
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
        Ok(self.page_document(facts)?.into())
    }

    pub fn page_document(&self, facts: &PageFacts) -> Result<DocumentPageDecision, String> {
        Ok(Self::page_decision(
            self.partition_frames(
                facts
                    .frames
                    .iter()
                    .map(|f| (f, OriginRead::None, None, false)),
                None,
                false,
            )?,
        ))
    }

    pub fn page_read(&self, p: &ReadPageFacts) -> Result<DocumentPageDecision, String> {
        Ok(Self::page_decision(
            self.partition_frames(
                p.frames
                    .iter()
                    .map(|f| (&f.frame, f.origin_read, None, false)),
                None,
                false,
            )?,
        ))
    }

    pub fn measured_page(&self, facts: &MeasuredPage) -> Result<DocumentPageDecision, String> {
        self.mapped_page(&facts.clone().into())
    }
    pub fn mapped_page(&self, facts: &MappedPage) -> Result<DocumentPageDecision, String> {
        Ok(Self::page_decision(self.partition(facts, false)?))
    }

    fn page_decision(view: Partition<'_>) -> DocumentPageDecision {
        DocumentPageDecision {
            mixed: view.mixed(),
            frames: view
                .frames
                .into_iter()
                .map(|(id, p)| {
                    (
                        id.to_owned(),
                        DocumentFrameDecision {
                            sealed: p.class.sealed,
                            frame: FrameDecision {
                                protected: p.class.protected,
                                role: p.class.role,
                                capture: p.capture(),
                            },
                        },
                    )
                })
                .collect(),
        }
    }
}
