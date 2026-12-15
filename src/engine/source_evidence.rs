#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Document<'a> {
    pub session: &'a str,
    pub target: &'a str,
    pub frame: &'a str,
    pub loader: &'a str,
    pub revision: &'a str,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Namespace<'a> {
    Script {
        context: i64,
        unique_world: &'a str,
        generation: u64,
    },
    StyleSheet,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Subject<'a> {
    pub document: Document<'a>,
    pub namespace: Namespace<'a>,
    pub id: &'a str,
}

impl Subject<'_> {
    fn identified(self) -> bool {
        let doc = self.document;
        [
            doc.session,
            doc.target,
            doc.frame,
            doc.loader,
            doc.revision,
            self.id,
        ]
        .iter()
        .all(|s| !s.is_empty())
            && match self.namespace {
                Namespace::Script { unique_world, .. } => !unique_world.is_empty(),
                Namespace::StyleSheet => true,
            }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Stage {
    Announcement,
    Use { through: u64 },
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Record<'a> {
    pub subject: Subject<'a>,
    pub ambiguous: bool,
    pub published: Option<std::num::NonZeroU64>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[cfg_attr(feature = "engine", derive(serde::Serialize))]
#[cfg_attr(feature = "engine", serde(rename_all = "camelCase"))]
pub enum RecordState {
    Unmatched,
    Announcement,
    Unissued,
    Ambiguous,
    AfterCut,
    Published,
}

pub fn record_state(captured: Subject<'_>, current: Record<'_>, stage: Stage) -> RecordState {
    if !captured.identified() || captured != current.subject {
        return RecordState::Unmatched;
    }
    match stage {
        Stage::Announcement => RecordState::Announcement,
        Stage::Use { .. } if current.ambiguous => RecordState::Ambiguous,
        Stage::Use { through } => match current.published {
            None => RecordState::Unissued,
            Some(n) if n.get() > through => RecordState::AfterCut,
            Some(_) => RecordState::Published,
        },
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Field<T> {
    Absent,
    Reported(T),
    Malformed,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ScriptName<'a> {
    ExplicitEmpty,
    Embedder(&'a str),
    DisplayLabel(&'a str),
}

pub fn script_name<'a>(
    display: &'a str,
    embedder: Field<&'a str>,
    has_source_url: Field<bool>,
) -> Option<ScriptName<'a>> {
    match embedder {
        Field::Reported("") => Some(ScriptName::ExplicitEmpty),
        Field::Reported(s) => Some(ScriptName::Embedder(s)),
        Field::Absent if matches!(has_source_url, Field::Absent | Field::Reported(false)) => {
            Some(ScriptName::DisplayLabel(display))
        }
        Field::Absent | Field::Malformed => None,
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Watch<'a> {
    pub document: Document<'a>,
    pub observer: &'a str,
    pub sequence: std::num::NonZeroU64,
    pub original_url: &'a str,
    pub navigation_seen_before_commit: bool,
    pub matching_script_request_seen: bool,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct WatchPair<'a> {
    pub guardian_session: &'a str,
    pub captured: Watch<'a>,
    pub current: Watch<'a>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[cfg_attr(feature = "engine", derive(serde::Serialize))]
#[cfg_attr(feature = "engine", serde(rename_all = "camelCase"))]
pub enum Adverse {
    Resource,
    DebugSymbols,
    SourceMap,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ScopedAdverse<'a> {
    pub subject: Subject<'a>,
    pub reason: Adverse,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[cfg_attr(feature = "engine", derive(serde::Serialize))]
#[cfg_attr(
    feature = "engine",
    serde(tag = "kind", content = "reason", rename_all = "camelCase")
)]
pub enum Observation {
    Unmatched,
    Unattributed,
    DocumentWatch,
    Contrary(Adverse),
}

pub fn observation(
    subject: Subject<'_>,
    reported_embedder: Field<&str>,
    watch: Option<WatchPair<'_>>,
    adverse: Option<ScopedAdverse<'_>>,
) -> Observation {
    if !subject.identified() {
        return Observation::Unmatched;
    }
    if let Some(fact) = adverse.filter(|fact| fact.subject == subject) {
        return Observation::Contrary(fact.reason);
    }
    if let (Namespace::Script { .. }, Field::Reported(embedder), Some(pair)) =
        (subject.namespace, reported_embedder, watch)
    {
        let live = pair.current;
        let original = live
            .original_url
            .split_once('#')
            .map_or(live.original_url, |(s, _)| s);
        if pair.captured == live
            && pair.guardian_session == live.observer
            && live.document == subject.document
            && !live.observer.is_empty()
            && live.observer != subject.document.session
            && live.navigation_seen_before_commit
            && !live.matching_script_request_seen
            && !original.is_empty()
            && original == embedder
        {
            return Observation::DocumentWatch;
        }
    }
    Observation::Unattributed
}
