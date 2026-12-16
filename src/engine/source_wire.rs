use super::dispatch::{keys, same, text, Proof};
use super::source_evidence::{
    self as source, Adverse, Document, Field, Namespace, Record, RecordState, ScopedAdverse, Stage,
    Subject, Watch, WatchPair,
};
use super::{Engine, MeasuredPage};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::num::NonZeroU64;

const LIMIT: usize = 65536;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SourceEvidenceFacts {
    pub page: MeasuredPage,
    pub addressed: Value,
    pub sources: Vec<Value>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
pub struct SourceAssessment {
    pub record: RecordState,
    pub observation: source::Observation,
}

const UNMATCHED: SourceAssessment = SourceAssessment {
    record: RecordState::Unmatched,
    observation: source::Observation::Unmatched,
};

fn counter(v: &Value) -> Option<u64> {
    let s = v.as_str()?;
    if s.len() > 20 || !s.bytes().all(|b| b.is_ascii_digit()) || (s.len() > 1 && s.starts_with('0'))
    {
        return None;
    }
    s.parse().ok()
}

fn document(v: &Value) -> Option<Document<'_>> {
    if !keys(v, "sessionId targetId frameId loaderId revision") {
        return None;
    }
    Some(Document {
        session: text(v, "sessionId")?,
        target: text(v, "targetId")?,
        frame: text(v, "frameId")?,
        loader: text(v, "loaderId")?,
        revision: text(v, "revision")?,
    })
}

fn subject(v: &Value) -> Option<Subject<'_>> {
    let id = text(v, "id")?;
    let document = document(&v["document"])?;
    let namespace = match text(v, "kind")? {
        "script" if keys(v, "id kind document executionContextId uniqueId generation") => {
            Namespace::Script {
                context: v["executionContextId"].as_i64()?,
                unique_world: text(v, "uniqueId")?,
                generation: counter(&v["generation"])?,
            }
        }
        "styleSheet" if keys(v, "id kind document") => Namespace::StyleSheet,
        _ => return None,
    };
    Some(Subject {
        document,
        namespace,
        id,
    })
}

fn watch(v: &Value) -> Option<Watch<'_>> {
    if !keys(v, "document observer sequence originalURL navigationSeenBeforeCommit matchingScriptRequestSeen") { return None; }
    Some(Watch {
        document: document(&v["document"])?,
        observer: text(v, "observer")?,
        sequence: NonZeroU64::new(counter(&v["sequence"])?)?,
        original_url: text(v, "originalURL")?,
        navigation_seen_before_commit: v["navigationSeenBeforeCommit"].as_bool()?,
        matching_script_request_seen: v["matchingScriptRequestSeen"].as_bool()?,
    })
}

fn adverse(v: &Value) -> Option<ScopedAdverse<'_>> {
    if !keys(v, "subject reason") {
        return None;
    }
    let reason = match text(v, "reason")? {
        "resource" => Adverse::Resource,
        "debugSymbols" => Adverse::DebugSymbols,
        "sourceMap" => Adverse::SourceMap,
        _ => return None,
    };
    Some(ScopedAdverse {
        subject: subject(&v["subject"])?,
        reason,
    })
}

pub(super) fn field_str(v: Option<&Value>) -> Field<&str> {
    v.map_or(Field::Absent, |v| {
        v.as_str().map_or(Field::Malformed, Field::Reported)
    })
}

pub(super) fn field_bool(v: Option<&Value>) -> Field<bool> {
    v.map_or(Field::Absent, |v| {
        v.as_bool().map_or(Field::Malformed, Field::Reported)
    })
}

struct Sample<'a> {
    captured: Subject<'a>,
    current: Record<'a>,
    stage: Stage,
    watch: Option<WatchPair<'a>>,
    adverse: Option<ScopedAdverse<'a>>,
}

fn sample(v: &Value) -> Option<Sample<'_>> {
    let stage = match text(v, "stage")? {
        "announcement" if keys(v, "stage captured current watch? adverse?") => Stage::Announcement,
        "use" if keys(v, "stage through captured current watch? adverse?") => Stage::Use {
            through: counter(&v["through"])?,
        },
        _ => return None,
    };
    let r = &v["current"];
    if !keys(r, "subject ambiguous published") {
        return None;
    }
    let current = Record {
        subject: subject(&r["subject"])?,
        ambiguous: r["ambiguous"].as_bool()?,
        published: if r["published"].is_null() {
            None
        } else {
            Some(NonZeroU64::new(counter(&r["published"])?)?)
        },
    };
    let watch = match v.get("watch") {
        None => None,
        Some(w) if keys(w, "guardianSession captured current") => Some(WatchPair {
            guardian_session: text(w, "guardianSession")?,
            captured: watch(&w["captured"])?,
            current: watch(&w["current"])?,
        }),
        _ => return None,
    };
    let adverse = match v.get("adverse") {
        None => None,
        Some(v) => Some(adverse(v)?),
    };
    Some(Sample {
        captured: subject(&v["captured"])?,
        current,
        stage,
        watch,
        adverse,
    })
}

fn metadata_adverse(
    engine: &Engine,
    meta: &Value,
    resource: &str,
    frame: &str,
    sheet: bool,
) -> Option<Option<Adverse>> {
    let restricted = |u: &str| {
        if !engine.shown_resource(u, sheet) {
            return true;
        }
        let Ok(mut parsed) = url::Url::parse(u) else {
            return true;
        };
        let scheme = match parsed.scheme() {
            "ws" => "http",
            "wss" => "https",
            _ => return false,
        };
        parsed.set_scheme(scheme).is_err() || !engine.shown_resource(parsed.as_str(), sheet)
    };
    if !resource.is_empty() && restricted(resource) {
        return Some(Some(Adverse::Resource));
    }
    if meta.get("redirected").is_some_and(|v| !v.is_boolean()) {
        return None;
    }
    if let Some(final_url) = meta.get("finalURL") {
        if restricted(final_url.as_str()?) {
            return Some(Some(Adverse::Resource));
        }
    }
    if let Some(ds) = meta.get("debugSymbols") {
        for entry in ds.as_array()? {
            if let Some(u) = entry.as_object()?.get("externalURL") {
                let u = u.as_str()?;
                if !u.is_empty() && restricted(u) {
                    return Some(Some(Adverse::DebugSymbols));
                }
            }
        }
    }
    if let Some(s) = meta.get("sourceMapURL") {
        let s = s.as_str()?;
        if !s.is_empty() {
            let base = if resource.is_empty() { frame } else { resource };
            let resolved = url::Url::parse(s).or_else(|_| url::Url::parse(base)?.join(s));
            if !resolved.is_ok_and(|u| !restricted(u.as_str())) {
                return Some(Some(Adverse::SourceMap));
            }
        }
    }
    Some(None)
}

fn observed_world(engine: &Engine, w: &Value, opaque_root: bool) -> bool {
    let (Some(origin), Some(default)) = (w["origin"].as_str(), w["isDefault"].as_bool()) else {
        return false;
    };
    if !matches!(origin, "" | "null" | "://" | "about://") {
        return !engine.url(origin) && !engine.foreign_world(origin);
    }
    if opaque_root && default && matches!(origin, "null" | "://") {
        return true;
    }
    let created = &w["createdWorld"];
    !default
        && origin.is_empty()
        && created["id"].as_i64() == w["id"].as_i64()
        && [
            "sessionId",
            "revision",
            "frameId",
            "loaderId",
            "uniqueId",
            "generation",
        ]
        .iter()
        .all(|k| same(w, created, k))
}

fn bound_frames(a: &Value) -> BTreeSet<&str> {
    a["boundFrames"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect()
}

fn usable(a: &SourceAssessment, want: RecordState) -> bool {
    a.record == want
        && matches!(
            a.observation,
            source::Observation::Unattributed | source::Observation::DocumentWatch
        )
}

impl Engine {
    pub fn source_evidence(
        &self,
        f: &SourceEvidenceFacts,
    ) -> Result<Vec<SourceAssessment>, String> {
        if f.sources.len() > LIMIT {
            return Err("too many source records".into());
        }
        let a = &f.addressed;
        let page = self.partition(&f.page, a["documentLocked"] != false)?;
        let proof = Proof {
            engine: self,
            page: &page,
            facts: a,
            revision: &f.page.revision,
        };
        let bound = bound_frames(a);
        let active = proof.source_active(&bound);
        f.sources
            .iter()
            .map(|raw| proof.assess_source(&bound, active, raw))
            .collect()
    }
}

pub(super) struct SourceIndex<'v> {
    bound: BTreeSet<&'v str>,
    active: bool,
    scripts: BTreeMap<&'v str, Option<&'v Value>>,
    sheets: BTreeMap<&'v str, Option<&'v Value>>,
}

impl<'a> Proof<'a, '_> {
    pub(super) fn source_index(&self) -> SourceIndex<'a> {
        let facts: &'a Value = self.facts;
        let bound = bound_frames(facts);
        let active = self.source_active(&bound);
        let mut index = SourceIndex {
            bound,
            active,
            scripts: BTreeMap::new(),
            sheets: BTreeMap::new(),
        };
        let items = facts["sourceEvidence"]
            .as_array()
            .filter(|items| items.len() <= LIMIT);
        for item in items.into_iter().flatten() {
            let s = &item["current"]["subject"];
            let map = match s["kind"].as_str() {
                Some("script") => &mut index.scripts,
                Some("styleSheet") => &mut index.sheets,
                _ => continue,
            };
            if let Some(id) = s["id"].as_str() {
                map.entry(id)
                    .and_modify(|unique| *unique = None)
                    .or_insert(Some(item));
            }
        }
        index
    }
}

impl Proof<'_, '_> {
    pub(super) fn assessed_source(
        &self,
        index: &SourceIndex<'_>,
        kind: &str,
        id: &str,
        want: RecordState,
    ) -> bool {
        let map = match kind {
            "scripts" => &index.scripts,
            "styleSheets" => &index.sheets,
            _ => return false,
        };
        let Some(Some(item)) = map.get(id) else {
            return false;
        };
        self.assess_source(&index.bound, index.active, item)
            .is_ok_and(|a| usable(&a, want))
    }

    fn source_active(&self, bound: &BTreeSet<&str>) -> bool {
        let a = self.facts;
        self.current()
            && a["level"] == "page"
            && a.get("guardPrivate").is_none_or(|v| v == false)
            && a["documentLocked"] == false
            && self
                .owner_if(&a["frame"], |id| bound.contains(id))
                .is_some_and(|p| {
                    Some(p.facts.id.as_str()) == self.page.root && self.source_owner(p, false)
                })
            && !self.page.missing_placement()
    }

    fn assess_source(
        &self,
        bound: &BTreeSet<&str>,
        active: bool,
        raw: &Value,
    ) -> Result<SourceAssessment, String> {
        let engine = self.engine;
        let a = self.facts;
        let item = sample(raw).ok_or_else(|| "invalid source evidence".to_owned())?;
        if !active {
            return Ok(UNMATCHED);
        }
        let s = item.current.subject;
        let state = source::record_state(item.captured, item.current, item.stage);
        if state == RecordState::Unmatched || text(a, "targetId") != Some(s.document.target) {
            return Ok(UNMATCHED);
        }
        let group = match s.namespace {
            Namespace::Script { .. } => "scripts",
            Namespace::StyleSheet => "styleSheets",
        };
        let r = &a[group][s.id];
        let doc = &raw["current"]["subject"]["document"];
        let Some(placed) = self
            .owner_if(r, |id| bound.contains(id))
            .filter(|p| self.source_owner(p, s.namespace == Namespace::StyleSheet))
        else {
            return Ok(UNMATCHED);
        };
        if r["visibility"] != "public"
            || r.get("documentLocked").is_some_and(|v| v != false)
            || !["sessionId", "frameId", "loaderId", "revision"]
                .iter()
                .all(|key| same(doc, r, key))
        {
            return Ok(UNMATCHED);
        }
        let embedder = field_str(r.get("embedderName"));
        let resource = match s.namespace {
            Namespace::Script {
                context,
                unique_world,
                generation,
            } => {
                let w = &a["sourceWorlds"][unique_world];
                if !(1..=9_007_199_254_740_991).contains(&context)
                    || r["executionContextId"].as_i64() != Some(context)
                    || w["id"].as_i64() != Some(context)
                    || text(w, "uniqueId") != Some(unique_world)
                    || counter(&w["generation"]) != Some(generation)
                    || w["visibility"] != "public"
                    || !["sessionId", "frameId", "loaderId", "revision"]
                        .iter()
                        .all(|k| same(r, w, k))
                    || !observed_world(
                        engine,
                        w,
                        self.opaque_root_world(placed, text(w, "uniqueId")),
                    )
                {
                    return Ok(UNMATCHED);
                }
                let Some(display) = r["url"].as_str() else {
                    return Ok(UNMATCHED);
                };
                match source::script_name(display, embedder, field_bool(r.get("hasSourceURL"))) {
                    Some(source::ScriptName::Embedder(u) | source::ScriptName::DisplayLabel(u)) => {
                        u
                    }
                    Some(source::ScriptName::ExplicitEmpty) => "",
                    None => return Ok(UNMATCHED),
                }
            }
            Namespace::StyleSheet => {
                let Some(label) = r["sourceURL"].as_str() else {
                    return Ok(UNMATCHED);
                };
                match (
                    field_bool(r.get("isInline")),
                    field_bool(r.get("hasSourceURL")),
                ) {
                    (Field::Reported(true), Field::Absent | Field::Reported(_))
                    | (Field::Reported(false), Field::Reported(true)) => "",
                    (
                        Field::Absent | Field::Reported(false),
                        Field::Absent | Field::Reported(false),
                    ) => label,
                    _ => return Ok(UNMATCHED),
                }
            }
        };
        let Some(mark) = metadata_adverse(
            engine,
            r,
            resource,
            &placed.facts.url,
            s.namespace == Namespace::StyleSheet,
        ) else {
            return Ok(UNMATCHED);
        };
        let adverse = mark
            .map(|reason| ScopedAdverse { subject: s, reason })
            .or(item.adverse);
        Ok(SourceAssessment {
            record: state,
            observation: source::observation(s, embedder, item.watch, adverse),
        })
    }
}
