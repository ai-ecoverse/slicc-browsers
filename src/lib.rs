#![forbid(unsafe_code)]

pub const SCHEMA: u32 = 1;

pub const CATALOG: &str = include_str!("../catalog.json");

pub const CATALOG_SCHEMA: &str = include_str!("../schema/catalog.schema.json");

pub const BROWSERS_SCHEMA: &str = include_str!("../schema/browsers.schema.json");

pub const CORPUS_SCHEMA: &str = include_str!("../schema/corpus.schema.json");

pub const ENGINE_VECTORS_SCHEMA: &str = include_str!("../schema/engine-vectors.schema.json");

#[cfg(feature = "corpus")]
pub const ENGINE_VECTORS: &str = include_str!("../engine-vectors.json");

pub const PROTECTED_SCHEMA: &str = include_str!("../schema/protected.schema.json");

pub const GUARD_VECTORS_SCHEMA: &str = include_str!("../schema/guard-vectors.schema.json");

pub const DEBUGGER_STAGE1_SCHEMA: &str = include_str!("../schema/debugger-stage1.schema.json");

#[cfg(feature = "corpus")]
pub const CORPUS: &str = include_str!("../corpus.json");

#[cfg(feature = "corpus")]
pub const PROTECTED: &str = include_str!("../protected.json");

#[cfg(feature = "corpus")]
pub const GUARD_VECTORS: &str = include_str!("../guard-vectors.json");

#[cfg(feature = "corpus")]
pub const DEBUGGER_STAGE1: &str = include_str!("../debugger-stage1.json");

#[cfg(feature = "serde")]
mod catalog;

#[cfg(feature = "serde")]
pub use catalog::*;

#[cfg(feature = "serde")]
mod startup;
#[cfg(feature = "serde")]
pub use startup::{startup_script, StartupOptions};

#[cfg(feature = "corpus")]
pub mod corpus;

#[cfg(feature = "corpus")]
pub mod protected;

#[cfg(feature = "engine")]
pub mod engine;

#[cfg(feature = "engine")]
mod origin_policy;

#[cfg(feature = "corpus")]
pub mod guard;

#[cfg(feature = "corpus")]
pub mod debugger_stage1;
