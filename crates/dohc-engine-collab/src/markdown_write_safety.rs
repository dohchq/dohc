use crate::{CollabError, DocKey, Ydoc};
use dohc_engine_reader::{CheckMarkdownWitness, Failure, Outcome, Reader};
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
};
use tokio::sync::OnceCell;

pub struct MarkdownConversionConsent {
    key: DocKey,
    session_id: String,
    lineage_claim_id: Option<String>,
    restore_generation: Option<i64>,
    source_sha256: String,
    head_sha256: Option<String>,
    consumed: std::sync::atomic::AtomicBool,
}

impl MarkdownConversionConsent {
    pub fn new(
        key: DocKey,
        session_id: String,
        lineage_claim_id: Option<String>,
        restore_generation: Option<i64>,
        source_sha256: String,
        head_sha256: Option<String>,
    ) -> Self {
        Self {
            key,
            session_id,
            lineage_claim_id,
            restore_generation,
            source_sha256,
            head_sha256,
            consumed: std::sync::atomic::AtomicBool::new(false),
        }
    }

    pub fn permits(
        &self,
        key: &DocKey,
        session_id: &str,
        lineage_claim_id: Option<&str>,
        restore_generation: Option<i64>,
        source_sha256: Option<&str>,
        head_sha256: Option<&str>,
    ) -> bool {
        !self.is_consumed()
            && self.key == *key
            && self.session_id == session_id
            && self.lineage_claim_id.as_deref() == lineage_claim_id
            && self.restore_generation == restore_generation
            && Some(self.source_sha256.as_str()) == source_sha256
            && self.head_sha256.as_deref() == head_sha256
    }

    pub fn is_consumed(&self) -> bool {
        self.consumed.load(std::sync::atomic::Ordering::Acquire)
    }

    pub fn permits_audited(
        &self,
        key: &DocKey,
        lineage_claim_id: Option<&str>,
        restore_generation: i64,
        source_sha256: Option<&str>,
        head_sha256: Option<&str>,
    ) -> bool {
        !self.is_consumed()
            && self.key == *key
            && self.lineage_claim_id.as_deref() == lineage_claim_id
            && self.restore_generation.unwrap_or(0) == restore_generation
            && Some(self.source_sha256.as_str()) == source_sha256
            && self.head_sha256.as_deref() == head_sha256
    }

    /// The first local append can originate the previously absent lineage.
    pub fn for_originated_claim(&self, lineage_claim_id: String) -> Option<Self> {
        if self.lineage_claim_id.is_some() || self.is_consumed() {
            return None;
        }
        Some(Self::new(
            self.key.clone(),
            self.session_id.clone(),
            Some(lineage_claim_id),
            self.restore_generation,
            self.source_sha256.clone(),
            self.head_sha256.clone(),
        ))
    }

    pub fn revoke(&self) {
        self.committed();
    }

    /// Revoke in-flight clones and retain the same session's unconsumed consent for a refused reset.
    pub fn revoke_with_replacement(&self) -> Option<Self> {
        if self
            .consumed
            .swap(true, std::sync::atomic::Ordering::AcqRel)
        {
            return None;
        }
        Some(Self::new(
            self.key.clone(),
            self.session_id.clone(),
            self.lineage_claim_id.clone(),
            self.restore_generation,
            self.source_sha256.clone(),
            self.head_sha256.clone(),
        ))
    }

    pub fn committed(&self) {
        self.consumed
            .store(true, std::sync::atomic::Ordering::Release);
    }
}

pub use crate::ydoc::MarkdownWriteSafety;

#[derive(Debug, Clone)]
pub enum PendingPreparation {
    Reader(Arc<crate::reader_resolver::PendingProof>),
    Witness {
        key: DocKey,
        path: String,
        pending: Arc<PendingWitnessCheck>,
    },
}

impl PendingPreparation {
    pub async fn resolve(&self) {
        match self {
            Self::Reader(pending) => pending.resolve().await,
            Self::Witness { pending, .. } => pending.resolve().await,
        }
    }
}

pub struct PendingWitnessCheck {
    reader: Arc<Reader>,
    request: CheckMarkdownWitness,
    result: OnceCell<Result<(String, bool), Failure>>,
    retries: u8,
}

impl std::fmt::Debug for PendingWitnessCheck {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("PendingWitnessCheck")
    }
}

impl PendingWitnessCheck {
    pub async fn resolve(&self) {
        self.result
            .get_or_init(|| async {
                match self
                    .reader
                    .check_markdown_witness(self.request.clone())
                    .await?
                {
                    Outcome::WitnessChecked {
                        source_sha256,
                        projection_sha256,
                        checker_identity,
                        keeps_meaning,
                    } if source_sha256 == self.request.source_sha256
                        && projection_sha256 == self.request.projection_sha256
                        && self.reader.checker_identity().as_ref() == Some(&checker_identity) =>
                    {
                        Ok((checker_identity, keeps_meaning))
                    }
                    _ => Err(Failure::Unavailable),
                }
            })
            .await;
    }
}

#[derive(Default)]
pub(crate) struct WitnessChecks(Mutex<VecDeque<Arc<PendingWitnessCheck>>>);

impl WitnessChecks {
    pub(crate) fn check(
        &self,
        reader: &Arc<Reader>,
        doc: &Ydoc,
        key: &DocKey,
        path: &str,
    ) -> Result<bool, CollabError> {
        if !doc.has_markdown_witness() {
            return Ok(true);
        }
        let Some(reference) = doc.markdown_source_reference() else {
            return Ok(false);
        };
        let Some(source) = doc.markdown_source(&reference) else {
            return Ok(false);
        };
        if source.len() > 2 * 1024 * 1024 {
            return Ok(false);
        }
        let mut entries = self.0.lock().unwrap();
        let identity = reader.checker_identity();
        let mut retries = 0;
        if let Some(index) = entries.iter().position(|entry| {
            entry.request.source_sha256 == reference.source_sha256
                && entry.request.projection_sha256 == reference.projection_sha256
        }) {
            let entry = entries.remove(index).unwrap();
            match entry.result.get() {
                Some(Ok((build, safe))) if identity.as_ref() == Some(build) => {
                    let safe = *safe;
                    entries.push_back(entry);
                    return Ok(safe);
                }
                Some(Err(failure))
                    if matches!(
                        failure,
                        Failure::Crashed
                            | Failure::NotStarted
                            | Failure::TimedOut
                            | Failure::Overloaded
                            | Failure::Superseded
                    ) && entry.retries == 0 =>
                {
                    retries = 1;
                }
                Some(Err(failure)) => {
                    eprintln!("engine: Markdown witness check failed: {failure:?}");
                    return Err(CollabError::MarkdownReaderUnavailable);
                }
                None => {
                    entries.push_back(entry.clone());
                    return Err(CollabError::MarkdownWitnessCheckPending {
                        key: key.clone(),
                        path: path.to_owned(),
                        pending: entry,
                    });
                }
                _ => {}
            }
        }
        while entries.len() >= 16 {
            let Some(index) = entries
                .iter()
                .position(|entry| Arc::strong_count(entry) == 1)
            else {
                return Err(CollabError::MarkdownReaderUnavailable);
            };
            entries.remove(index);
        }
        let pending = Arc::new(PendingWitnessCheck {
            reader: reader.clone(),
            request: CheckMarkdownWitness {
                source: source.into_bytes(),
                source_sha256: reference.source_sha256,
                projection_sha256: reference.projection_sha256,
            },
            result: OnceCell::new(),
            retries,
        });
        entries.push_back(pending.clone());
        Err(CollabError::MarkdownWitnessCheckPending {
            key: key.clone(),
            path: path.to_owned(),
            pending,
        })
    }
}

pub fn check_witness(
    doc: &Ydoc,
    key: &DocKey,
    path: &str,
    resolver: Option<&crate::reader_resolver::ReaderResolver>,
) -> Result<bool, CollabError> {
    match resolver {
        Some(resolver) => resolver.check_witness(doc, key, path),
        None => Ok(!doc.has_markdown_witness()),
    }
}

pub fn holds(
    safety: &MarkdownWriteSafety,
    witness_source_sha256: Option<&str>,
    head_sha256: Option<&str>,
) -> bool {
    *safety == MarkdownWriteSafety::UnsafeWitness
        && (head_sha256.is_none() || head_sha256 == witness_source_sha256)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn conversion_consent_is_scoped_and_consumed_only_after_commit() {
        let key = DocKey::new("w", "main", "object").unwrap();
        let consent = MarkdownConversionConsent::new(
            key.clone(),
            "session".into(),
            None,
            Some(4),
            "source".into(),
            None,
        );
        assert!(consent.permits(&key, "session", None, Some(4), Some("source"), None));
        assert!(!consent.permits(&key, "other", None, Some(4), Some("source"), None));
        assert!(!consent.permits(&key, "session", None, Some(5), Some("source"), None));
        assert!(!consent.permits(&key, "session", None, Some(4), Some("other"), None));
        assert!(!consent.permits(&key, "session", None, Some(4), Some("source"), Some("head")));
        let claimed = consent.for_originated_claim("claim".into()).unwrap();
        assert!(claimed.permits(
            &key,
            "session",
            Some("claim"),
            Some(4),
            Some("source"),
            None
        ));
        assert!(claimed.for_originated_claim("replacement".into()).is_none());
        claimed.committed();
        assert!(!claimed.permits(
            &key,
            "session",
            Some("claim"),
            Some(4),
            Some("source"),
            None
        ));
        assert!(claimed.for_originated_claim("claim".into()).is_none());
        assert!(!consent.is_consumed());
        let consent = Arc::new(consent);
        Arc::clone(&consent).revoke();
        assert!(consent.is_consumed());
    }

    #[tokio::test]
    async fn checker_failure_never_grants_safety() {
        let doc = Ydoc::wire();
        let key = DocKey::new("w", "main", "object").unwrap();
        let resolver = crate::reader_resolver::ReaderResolver::new(Arc::new(Reader::new(None)));
        assert!(check_witness(&doc, &key, "note.md", None).unwrap());
        assert!(check_witness(&doc, &key, "note.md", Some(&resolver)).unwrap());
        doc.rewrite_content_to_markdown_preserving_source(crate::ContentKind::Richdoc, "plain")
            .unwrap();
        assert!(!check_witness(&doc, &key, "note.md", None).unwrap());
        let Err(CollabError::MarkdownWitnessCheckPending { pending, .. }) =
            check_witness(&doc, &key, "note.md", Some(&resolver))
        else {
            panic!("expected preparation");
        };
        pending.resolve().await;
        assert!(matches!(
            check_witness(&doc, &key, "note.md", Some(&resolver)),
            Err(CollabError::MarkdownReaderUnavailable)
        ));
    }
}
