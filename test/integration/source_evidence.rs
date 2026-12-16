mod source_evidence_owners;
mod source_evidence_sheets;
mod source_evidence_strict;
mod source_evidence_wire;

use slicc_browsers::engine::source_evidence::*;
use std::num::NonZeroU64;

const DOC: Document<'static> = Document {
    session: "A1",
    target: "T",
    frame: "T",
    loader: "L0",
    revision: "r0",
};
const WORLD: Namespace<'static> = Namespace::Script {
    context: 8,
    unique_world: "page-world",
    generation: 0,
};
const SCRIPT: Subject<'static> = Subject {
    document: DOC,
    namespace: WORLD,
    id: "mapped",
};
const SHEET: Subject<'static> = Subject {
    document: DOC,
    namespace: Namespace::StyleSheet,
    id: "inline",
};
const ADDRESS: &str = "https://example.test/doc";

fn record(subject: Subject<'_>, seq: u64) -> Record<'_> {
    Record {
        subject,
        ambiguous: false,
        published: NonZeroU64::new(seq),
    }
}

fn watch() -> Watch<'static> {
    Watch {
        document: DOC,
        observer: "guardian",
        sequence: NonZeroU64::MIN,
        original_url: "https://example.test/doc#start",
        navigation_seen_before_commit: true,
        matching_script_request_seen: false,
    }
}

fn pair(captured: Watch<'static>, current: Watch<'static>) -> WatchPair<'static> {
    WatchPair {
        guardian_session: "guardian",
        captured,
        current,
    }
}

#[test]
fn an_announcement_does_not_assign_a_publication() {
    for s in [SCRIPT, SHEET] {
        let r = record(s, 0);
        assert_eq!(
            record_state(s, r, Stage::Announcement),
            RecordState::Announcement
        );
        assert_eq!(
            record_state(s, r, Stage::Use { through: 0 }),
            RecordState::Unissued
        );
        assert_eq!(r.published, None);
    }
}

#[test]
fn use_observes_the_dispatch_cut_not_just_the_latest_record() {
    for (s, seq) in [(SCRIPT, 1), (SHEET, 2)] {
        let r = record(s, seq);
        assert_eq!(
            record_state(s, r, Stage::Use { through: seq - 1 }),
            RecordState::AfterCut
        );
        for through in [seq, seq + 17, u64::MAX] {
            assert_eq!(
                record_state(s, r, Stage::Use { through }),
                RecordState::Published
            );
        }
    }
    let r = record(SCRIPT, u64::MAX);
    assert_eq!(
        record_state(
            SCRIPT,
            r,
            Stage::Use {
                through: u64::MAX - 1
            }
        ),
        RecordState::AfterCut
    );
}

#[test]
fn publication_after_reannouncement_does_not_resolve_reuse_for_a_read_or_row() {
    for s in [SCRIPT, SHEET] {
        let r = Record {
            ambiguous: true,
            ..record(s, 2)
        };
        assert_eq!(
            record_state(s, r, Stage::Announcement),
            RecordState::Announcement
        );
        assert_eq!(
            record_state(s, r, Stage::Use { through: 2 }),
            RecordState::Ambiguous
        );
    }
}

#[test]
fn record_keys_are_scoped_to_the_caller_document_and_source_instance() {
    let using = Stage::Use { through: 1 };
    for doc in [
        Document {
            session: "A2",
            ..DOC
        },
        Document { target: "U", ..DOC },
        Document { frame: "F", ..DOC },
        Document {
            loader: "L1",
            ..DOC
        },
        Document {
            revision: "r1",
            ..DOC
        },
    ] {
        assert_eq!(
            record_state(
                SCRIPT,
                record(
                    Subject {
                        document: doc,
                        ..SCRIPT
                    },
                    1
                ),
                using
            ),
            RecordState::Unmatched
        );
    }
    for ns in [
        Namespace::StyleSheet,
        Namespace::Script {
            context: 8,
            unique_world: "other-world",
            generation: 0,
        },
        Namespace::Script {
            context: 8,
            unique_world: "page-world",
            generation: 1,
        },
        Namespace::Script {
            context: 9,
            unique_world: "page-world",
            generation: 0,
        },
    ] {
        assert_eq!(
            record_state(
                SCRIPT,
                record(
                    Subject {
                        namespace: ns,
                        ..SCRIPT
                    },
                    1
                ),
                using
            ),
            RecordState::Unmatched
        );
    }
    assert_eq!(
        record_state(
            SCRIPT,
            record(
                Subject {
                    id: "other-id",
                    ..SCRIPT
                },
                1
            ),
            using
        ),
        RecordState::Unmatched
    );
    for s in [
        Subject { id: "", ..SCRIPT },
        Subject {
            document: Document { loader: "", ..DOC },
            ..SHEET
        },
        Subject {
            namespace: Namespace::Script {
                unique_world: "",
                context: 8,
                generation: 0,
            },
            ..SCRIPT
        },
    ] {
        assert_eq!(record_state(s, record(s, 1), using), RecordState::Unmatched);
    }
}

#[test]
fn absent_and_empty_embedder_names_remain_distinguishable() {
    for flag in [
        Field::Absent,
        Field::Reported(false),
        Field::Reported(true),
        Field::Malformed,
    ] {
        assert_eq!(
            script_name(ADDRESS, Field::Reported(""), flag),
            Some(ScriptName::ExplicitEmpty)
        );
        assert_eq!(
            script_name(ADDRESS, Field::Reported(ADDRESS), flag),
            Some(ScriptName::Embedder(ADDRESS))
        );
        assert_eq!(script_name(ADDRESS, Field::Malformed, flag), None);
        let label = matches!(flag, Field::Absent | Field::Reported(false));
        assert_eq!(
            script_name(ADDRESS, Field::Absent, flag),
            label.then_some(ScriptName::DisplayLabel(ADDRESS))
        );
    }
}

#[test]
fn only_the_reported_embedder_can_match_a_current_document_watch() {
    let w = watch();
    let both = Some(pair(w, w));
    assert_eq!(
        observation(SCRIPT, Field::Reported(ADDRESS), both, None),
        Observation::DocumentWatch
    );
    for name in [
        Field::Malformed,
        Field::Reported(""),
        Field::Absent,
        Field::Reported("https://example.test/other"),
    ] {
        assert_eq!(
            observation(SCRIPT, name, both, None),
            Observation::Unattributed
        );
    }
    assert_eq!(
        observation(SHEET, Field::Reported(ADDRESS), both, None),
        Observation::Unattributed
    );
}

#[test]
fn changing_the_watch_changes_only_the_observation() {
    let w = watch();
    let name = Field::Reported(ADDRESS);
    let r = record(SCRIPT, 1);
    for other in [
        Watch {
            observer: "other-guardian",
            ..w
        },
        Watch {
            sequence: NonZeroU64::new(2).unwrap(),
            ..w
        },
        Watch {
            document: Document {
                loader: "L1",
                ..DOC
            },
            ..w
        },
        Watch {
            navigation_seen_before_commit: false,
            ..w
        },
        Watch {
            matching_script_request_seen: true,
            ..w
        },
    ] {
        assert_eq!(
            observation(SCRIPT, name, Some(pair(w, other)), None),
            Observation::Unattributed
        );
    }
    for invalid in [
        Watch {
            matching_script_request_seen: true,
            ..w
        },
        Watch {
            observer: DOC.session,
            ..w
        },
        Watch { observer: "", ..w },
        Watch {
            document: Document {
                frame: "sibling",
                ..DOC
            },
            ..w
        },
    ] {
        assert_eq!(
            observation(SCRIPT, name, Some(pair(invalid, invalid)), None),
            Observation::Unattributed
        );
    }
    assert_eq!(
        observation(
            SCRIPT,
            name,
            Some(WatchPair {
                guardian_session: "other",
                ..pair(w, w)
            }),
            None
        ),
        Observation::Unattributed
    );
    assert_eq!(
        observation(SCRIPT, name, None, None),
        Observation::Unattributed
    );
    assert_eq!(
        record_state(SCRIPT, r, Stage::Use { through: 1 }),
        RecordState::Published
    );
}

#[test]
fn a_scoped_adverse_observation_is_independent_of_publication() {
    let w = watch();
    for reason in [Adverse::Resource, Adverse::DebugSymbols, Adverse::SourceMap] {
        let fact = ScopedAdverse {
            subject: SCRIPT,
            reason,
        };
        assert_eq!(
            observation(
                SCRIPT,
                Field::Reported(ADDRESS),
                Some(pair(w, w)),
                Some(fact)
            ),
            Observation::Contrary(reason)
        );
        assert_eq!(
            observation(SCRIPT, Field::Absent, None, Some(fact)),
            Observation::Contrary(reason)
        );
        assert_eq!(
            observation(SHEET, Field::Absent, None, Some(fact)),
            Observation::Unattributed
        );
        assert_eq!(
            record_state(SCRIPT, record(SCRIPT, 1), Stage::Use { through: 1 }),
            RecordState::Published
        );
    }
    let invalid = Subject { id: "", ..SCRIPT };
    assert_eq!(
        observation(invalid, Field::Absent, None, None),
        Observation::Unmatched
    );
}
