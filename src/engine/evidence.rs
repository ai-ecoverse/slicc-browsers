use super::page::{MeasuredPage, Partition};
use super::{Engine, Role, UrlClass};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum EvidenceSource {
    FrameTree,
    ResourceTree,
    RuntimeContext,
    BackendError,
    ObjectReceiver,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentEvidence {
    pub frame_id: String,
    pub loader_id: String,
    pub protected: bool,
    pub source: EvidenceSource,
    pub generation: Option<u64>,
    pub origin: Option<String>,
}

const fn rank(class: &UrlClass) -> u8 {
    if !class.protected {
        0
    } else {
        match class.role {
            Role::Seven => 1,
            Role::Extension => 2,
            _ => 3,
        }
    }
}

impl Engine {
    pub(super) fn apply_evidence(
        &self,
        page: &MeasuredPage,
        view: &mut Partition<'_>,
    ) -> Result<(), String> {
        let mut latest = page.protected_generation.unwrap_or_default();
        for fact in &page.evidence {
            if !fact.protected || fact.frame_id.is_empty() || fact.generation == Some(0) {
                return Err("invalid document evidence".into());
            }
            let generation = fact.generation.or(page.protected_generation).unwrap_or(1);
            if generation == 0
                || page
                    .protected_generation
                    .is_some_and(|last| last < generation)
            {
                return Err("invalid evidence generation".into());
            }
            latest = latest.max(generation);
            let Some(p) = view.frames.get_mut(fact.frame_id.as_str()) else {
                continue;
            };
            let loader = p.facts.loader_id.as_deref().unwrap_or_default();
            if loader.is_empty() && !p.initial_document {
                p.unplaced_positive = true;
            } else if loader != fact.loader_id {
                continue;
            }
            let known = UrlClass {
                protected: true,
                role: Role::Unparseable,
                origin: None,
            };
            let c = fact
                .origin
                .as_deref()
                .map(|o| self.url_class(o))
                .filter(|c| c.protected)
                .unwrap_or(known);
            if rank(&c) > rank(&p.class) {
                p.class.class = c;
                p.foreign_extension = !p.class.sealed
                    && p.class
                        .origin
                        .as_deref()
                        .is_some_and(|o| self.extension_frame(o));
            }
        }
        view.protected_generation = latest;
        Ok(())
    }
}

impl Partition<'_> {
    pub(super) fn stale_positive(&self, generation: Option<u64>) -> bool {
        generation.map_or(self.protected_generation != 0, |g| {
            g != self.protected_generation
        })
    }
    pub(super) fn missing_placement(&self) -> bool {
        self.frames.values().any(|f| f.unplaced_positive)
    }
}
