use std::collections::HashMap;
use std::sync::Arc;

use tokio::sync::{watch, OwnedRwLockReadGuard, RwLock};

use crate::generated::proxy_control_plane::{ModelState, RoutingEntry, RoutingMap};

/// In-memory cache of the routing map, refreshed via Redis pub/sub.
#[derive(Clone)]
pub struct RoutingMapCache {
    inner: Arc<RwLock<CacheState>>,
    notify: watch::Sender<()>,
    receiver: watch::Receiver<()>,
}

/// Entries plus the per-model change bookkeeping, all under one write lock so a reader can
/// never observe a new entry with a stale generation (or the reverse).
#[derive(Default)]
struct CacheState {
    entries: HashMap<String, CachedEntry>,
    /// Monotonic mutation counter, advanced once per replacement that changes an entry.
    generation: u64,
    /// For each model, the [`generation`](Self::generation) at which its entry last differed.
    changed_at: HashMap<String, u64>,
}

#[derive(Clone)]
struct CachedEntry {
    value: RoutingEntry,
    /// Requests hold a read lease from final endpoint selection through the upstream response.
    /// A destructive map replacement takes the write side before publishing its acknowledgement.
    gate: Arc<RwLock<()>>,
}

/// A routing snapshot whose old-generation requests are visible to propagation barriers.
pub struct RoutingLease {
    pub entry: RoutingEntry,
    _guard: OwnedRwLockReadGuard<()>,
}

impl Default for RoutingMapCache {
    fn default() -> Self {
        Self::new()
    }
}

impl RoutingMapCache {
    pub fn new() -> Self {
        let (notify, receiver) = watch::channel(());
        Self { inner: Arc::new(RwLock::new(CacheState::default())), notify, receiver }
    }

    pub async fn get(&self, model_name: &str) -> Option<RoutingEntry> {
        self.inner.read().await.entries.get(model_name).map(|entry| entry.value.clone())
    }

    pub async fn get_all(&self) -> RoutingMap {
        self.inner
            .read()
            .await
            .entries
            .iter()
            .map(|(name, entry)| (name.clone(), entry.value.clone()))
            .collect()
    }

    /// Generation at which `model_name`'s entry last changed; `0` means never seen.
    ///
    /// Parked requests sample this before reading their entry and again after each wakeup: an
    /// unchanged value means the wake was for another model, so the entry need not be re-read
    /// (#10). Monotonic, and stored in the map rather than carried in the lossy watch payload,
    /// so a burst of updates cannot lose the transition a request cares about.
    pub async fn changed_generation(&self, model_name: &str) -> u64 {
        self.inner.read().await.changed_at.get(model_name).copied().unwrap_or(0)
    }

    /// Project the routing map through `f` while holding the read guard, cloning
    /// nothing of `RoutingEntry`. Used by the model listings; `get_all` stays for
    /// callers that need a full snapshot (`state/redis_sync.rs:93,195`,
    /// `routing/map.rs:144,151`). `f` must not call back into the cache
    /// mutatively: the read guard is held throughout, so a write from inside
    /// would deadlock.
    pub async fn project<T>(&self, f: impl Fn(&str, &RoutingEntry) -> T) -> Vec<T> {
        self.inner.read().await.entries.iter().map(|(name, entry)| f(name, &entry.value)).collect()
    }

    pub async fn replace(&self, map: RoutingMap) {
        // Only changes that can make a previously selectable endpoint unavailable need to wait.
        // Endpoint additions and diagnostic timestamp changes can publish immediately.
        let mut gates = {
            let current = self.inner.read().await;
            current
                .entries
                .iter()
                .filter(|(name, old)| requires_quiescence(&old.value, map.get(*name)))
                .map(|(name, old)| (name.clone(), old.gate.clone()))
                .collect::<Vec<_>>()
        };
        gates.sort_by(|a, b| a.0.cmp(&b.0));

        // Acquiring the old generation's write side waits for all requests that selected through
        // it to finish. A request that raced us either acquired its read lease first (we wait) or
        // observes the new generation after the swap in get_with_lease.
        let mut quiescence_guards = Vec::with_capacity(gates.len());
        for (_, gate) in gates {
            quiescence_guards.push(gate.write_owned().await);
        }

        let mut state = self.inner.write().await;
        // Parking only acts on its own model, so advance `changed_at` for the models whose state
        // or endpoints actually differ — plus every added and removed key. An identical
        // replacement advances nothing, and an unrelated update leaves other models' generations
        // alone (#10).
        let mut changed = Vec::new();
        for name in map.keys() {
            match state.entries.get(name) {
                Some(old) if !entry_differs(&old.value, &map[name]) => {}
                _ => changed.push(name.clone()),
            }
        }
        for name in state.entries.keys() {
            if !map.contains_key(name) {
                changed.push(name.clone());
            }
        }
        if !changed.is_empty() {
            state.generation += 1;
            let generation = state.generation;
            for name in changed {
                state.changed_at.insert(name, generation);
            }
        }

        let next = map
            .into_iter()
            .map(|(name, value)| {
                let gate = match state.entries.get(&name) {
                    Some(old) if !requires_quiescence(&old.value, Some(&value)) => old.gate.clone(),
                    _ => Arc::new(RwLock::new(())),
                };
                (name, CachedEntry { value, gate })
            })
            .collect();
        state.entries = next;
        drop(state);
        let _ = self.notify.send(());
        drop(quiescence_guards);
    }

    /// Acquire a current routing entry and pin its generation until the returned lease is dropped.
    /// The post-acquire identity check closes the race where a destructive writer obtains the gate
    /// between our map lookup and read-lock acquisition.
    pub async fn get_with_lease(&self, model_name: &str) -> Option<RoutingLease> {
        loop {
            let snapshot = self.inner.read().await.entries.get(model_name).cloned()?;
            let guard = snapshot.gate.clone().read_owned().await;
            let still_current = self
                .inner
                .read()
                .await
                .entries
                .get(model_name)
                .is_some_and(|current| Arc::ptr_eq(&current.gate, &snapshot.gate));
            if still_current {
                return Some(RoutingLease { entry: snapshot.value, _guard: guard });
            }
            drop(guard);
        }
    }

    /// Wait until every request admitted through the current cache generations has finished.
    /// Redis disconnect handling marks the proxy unavailable first, then calls this before
    /// removing its presence key so a control-plane cutover cannot mistake "not admitting" for
    /// "no old request is still using the runner".
    pub async fn quiesce_all(&self) {
        let mut gates = self
            .inner
            .read()
            .await
            .entries
            .iter()
            .map(|(name, entry)| (name.clone(), entry.gate.clone()))
            .collect::<Vec<_>>();
        gates.sort_by(|a, b| a.0.cmp(&b.0));

        let mut guards = Vec::with_capacity(gates.len());
        for (_, gate) in gates {
            guards.push(gate.write_owned().await);
        }
    }

    /// Staged replacement for `model_name`. Goes through `replace`, whose diff advances this
    /// model's generation (and, when nothing else changed, only this model's).
    #[allow(dead_code)]
    pub async fn update_entry(&self, model_name: String, entry: RoutingEntry) {
        let mut map = self.get_all().await;
        map.insert(model_name, entry);
        self.replace(map).await;
    }

    /// Drop `model_name` from the map. The removal is a change: `replace` advances its
    /// generation, so a parked request re-reads and observes the vanished entry.
    #[allow(dead_code)]
    pub async fn remove_entry(&self, model_name: &str) {
        let mut map = self.get_all().await;
        map.remove(model_name);
        self.replace(map).await;
    }

    /// Subscribe to routing map changes. Returns a receiver that can be used
    /// to wait for state transitions (used by the parking subsystem).
    pub fn subscribe(&self) -> watch::Receiver<()> {
        self.receiver.clone()
    }

    #[allow(dead_code)]
    pub async fn models_in_state(&self, state: ModelState) -> Vec<String> {
        self.inner
            .read()
            .await
            .entries
            .iter()
            .filter(|(_, entry)| entry.value.state == state)
            .map(|(name, _)| name.clone())
            .collect()
    }
}

/// Whether two entries differ in the fields parking acts on: model state and endpoint set.
/// `updated_at` and metadata-only changes do not wake parked requests.
fn entry_differs(old: &RoutingEntry, new: &RoutingEntry) -> bool {
    old.state != new.state
        || old.endpoints.len() != new.endpoints.len()
        || old.endpoints.iter().zip(&new.endpoints).any(|(old, new)| {
            old.host != new.host
                || old.port != new.port
                || old.weight != new.weight
                || old.healthy != new.healthy
                || old.runner_id != new.runner_id
        })
}

fn requires_quiescence(old: &RoutingEntry, new: Option<&RoutingEntry>) -> bool {
    if old.state == ModelState::Active && new.is_none_or(|entry| entry.state != ModelState::Active)
    {
        return true;
    }

    old.endpoints.iter().any(|old_endpoint| {
        old_endpoint.healthy
            && old_endpoint.weight > 0
            && new.is_none_or(|entry| {
                !entry.endpoints.iter().any(|new_endpoint| {
                    new_endpoint.host == old_endpoint.host
                        && new_endpoint.port == old_endpoint.port
                        && new_endpoint.healthy
                        && new_endpoint.weight > 0
                })
            })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::generated::proxy_control_plane::{Protocol, RunnerEndpoint};

    fn entry(weight: u32) -> RoutingEntry {
        RoutingEntry {
            model_name: "m1".to_string(),
            state: ModelState::Active,
            protocol: Protocol::Openai,
            endpoints: vec![RunnerEndpoint {
                host: "127.0.0.1".to_string(),
                port: 8000,
                weight,
                healthy: true,
                runner_id: Some("runner-old".to_string()),
            }],
            updated_at: "2026-01-01T00:00:00Z".to_string(),
            metadata: None,
        }
    }

    fn named_entry(name: &str, state: ModelState) -> RoutingEntry {
        RoutingEntry { model_name: name.to_string(), state, ..entry(1) }
    }

    /// The `do_park` generation gate: check once, then re-check only when this model's
    /// generation advanced since the previous check — an unrelated update must not cost a read.
    async fn park_until_settled(
        cache: &RoutingMapCache,
        model: &str,
        rx: &mut watch::Receiver<()>,
    ) -> Option<RoutingEntry> {
        let mut generation = cache.changed_generation(model).await;
        let mut check_entry = true;
        loop {
            if check_entry {
                let current = cache.get(model).await;
                if current.as_ref().is_none_or(|entry| entry.state != ModelState::Sleeping) {
                    return current;
                }
            }
            rx.changed().await.expect("routing cache alive");
            let latest = cache.changed_generation(model).await;
            check_entry = latest != generation;
            generation = latest;
        }
    }

    #[tokio::test]
    async fn destructive_replace_waits_for_old_generation_requests() {
        let cache = RoutingMapCache::new();
        cache.replace(HashMap::from([("m1".to_string(), entry(1))])).await;
        let lease = cache.get_with_lease("m1").await.unwrap();

        let replacing = {
            let cache = cache.clone();
            tokio::spawn(async move {
                cache.replace(HashMap::from([("m1".to_string(), entry(0))])).await;
            })
        };
        tokio::task::yield_now().await;
        assert!(!replacing.is_finished());

        drop(lease);
        replacing.await.unwrap();
        assert_eq!(cache.get("m1").await.unwrap().endpoints[0].weight, 0);
    }

    #[tokio::test]
    async fn additive_replace_does_not_wait_for_existing_requests() {
        let cache = RoutingMapCache::new();
        cache.replace(HashMap::from([("m1".to_string(), entry(1))])).await;
        let _lease = cache.get_with_lease("m1").await.unwrap();
        let mut with_replica = entry(1);
        with_replica.endpoints.push(RunnerEndpoint {
            host: "127.0.0.2".to_string(),
            port: 8001,
            weight: 1,
            healthy: true,
            runner_id: Some("runner-new".to_string()),
        });

        tokio::time::timeout(
            std::time::Duration::from_millis(100),
            cache.replace(HashMap::from([("m1".to_string(), with_replica)])),
        )
        .await
        .expect("endpoint additions must not wait for the old generation");
    }

    #[tokio::test]
    async fn disconnect_quiescence_waits_for_current_generation_requests() {
        let cache = RoutingMapCache::new();
        cache.replace(HashMap::from([("m1".to_string(), entry(1))])).await;
        let lease = cache.get_with_lease("m1").await.unwrap();

        let quiescing = {
            let cache = cache.clone();
            tokio::spawn(async move { cache.quiesce_all().await })
        };
        tokio::task::yield_now().await;
        assert!(!quiescing.is_finished());

        drop(lease);
        quiescing.await.unwrap();
    }

    #[tokio::test]
    async fn unrelated_update_leaves_other_models_generation_alone() {
        let cache = RoutingMapCache::new();
        cache
            .replace(HashMap::from([
                ("a".to_string(), named_entry("a", ModelState::Sleeping)),
                ("b".to_string(), named_entry("b", ModelState::Sleeping)),
            ]))
            .await;
        let a_before = cache.changed_generation("a").await;
        let b_before = cache.changed_generation("b").await;

        cache
            .replace(HashMap::from([
                ("a".to_string(), named_entry("a", ModelState::Sleeping)),
                ("b".to_string(), named_entry("b", ModelState::Active)),
            ]))
            .await;

        assert_eq!(cache.changed_generation("a").await, a_before, "A must not advance");
        assert!(cache.changed_generation("b").await > b_before, "B must advance");
    }

    #[tokio::test]
    async fn identical_replace_advances_no_generation() {
        let cache = RoutingMapCache::new();
        let map = || {
            HashMap::from([
                ("a".to_string(), named_entry("a", ModelState::Sleeping)),
                ("b".to_string(), named_entry("b", ModelState::Active)),
            ])
        };
        cache.replace(map()).await;
        let a = cache.changed_generation("a").await;
        let b = cache.changed_generation("b").await;
        assert!(a > 0 && b > 0);

        cache.replace(map()).await;

        assert_eq!(cache.changed_generation("a").await, a);
        assert_eq!(cache.changed_generation("b").await, b);
    }

    #[tokio::test]
    async fn add_update_and_remove_advance_only_the_affected_model() {
        let cache = RoutingMapCache::new();
        cache
            .replace(HashMap::from([("a".to_string(), named_entry("a", ModelState::Sleeping))]))
            .await;
        let a_added = cache.changed_generation("a").await;
        assert!(a_added > 0, "an added model must advance its generation");
        assert_eq!(cache.changed_generation("b").await, 0);

        cache.update_entry("b".to_string(), named_entry("b", ModelState::Sleeping)).await;
        let b_added = cache.changed_generation("b").await;
        assert!(b_added > a_added);
        assert_eq!(cache.changed_generation("a").await, a_added);

        cache.update_entry("a".to_string(), named_entry("a", ModelState::Active)).await;
        let a_updated = cache.changed_generation("a").await;
        assert!(a_updated > a_added);
        assert_eq!(cache.changed_generation("b").await, b_added);

        cache.remove_entry("b").await;
        assert!(cache.changed_generation("b").await > b_added, "a removal must advance");
        assert_eq!(cache.changed_generation("a").await, a_updated);
    }

    #[tokio::test]
    async fn parked_request_keeps_its_own_transition_across_a_burst_of_unrelated_updates() {
        let cache = RoutingMapCache::new();
        cache
            .replace(HashMap::from([
                ("a".to_string(), named_entry("a", ModelState::Sleeping)),
                ("b".to_string(), named_entry("b", ModelState::Sleeping)),
                ("c".to_string(), named_entry("c", ModelState::Sleeping)),
            ]))
            .await;
        let mut rx = cache.subscribe();
        let before = cache.changed_generation("a").await;

        // Every update below lands before the receiver is polled; the shared watch channel keeps
        // only the latest notification (the trap the issue documents), so only the map-stored
        // generation can still attribute A's transition.
        cache.update_entry("b".to_string(), named_entry("b", ModelState::Active)).await;
        cache.update_entry("c".to_string(), named_entry("c", ModelState::Error)).await;
        cache.update_entry("a".to_string(), named_entry("a", ModelState::Active)).await;
        cache.update_entry("b".to_string(), named_entry("b", ModelState::Sleeping)).await;
        cache.update_entry("c".to_string(), named_entry("c", ModelState::Sleeping)).await;

        rx.changed().await.expect("routing cache alive");
        assert!(cache.changed_generation("a").await > before);
        assert_eq!(cache.get("a").await.unwrap().state, ModelState::Active);
    }

    #[tokio::test]
    async fn parked_request_observes_active_error_and_removal_promptly() {
        for outcome in ["active", "error", "removed"] {
            let cache = RoutingMapCache::new();
            cache
                .replace(HashMap::from([
                    ("a".to_string(), named_entry("a", ModelState::Sleeping)),
                    ("b".to_string(), named_entry("b", ModelState::Sleeping)),
                ]))
                .await;
            let mut rx = cache.subscribe();
            let waiter = {
                let cache = cache.clone();
                tokio::spawn(async move { park_until_settled(&cache, "a", &mut rx).await })
            };

            cache.update_entry("b".to_string(), named_entry("b", ModelState::Active)).await;
            match outcome {
                "active" => {
                    cache.update_entry("a".to_string(), named_entry("a", ModelState::Active)).await
                }
                "error" => {
                    cache.update_entry("a".to_string(), named_entry("a", ModelState::Error)).await
                }
                _ => cache.remove_entry("a").await,
            }

            let entry = tokio::time::timeout(std::time::Duration::from_secs(1), waiter)
                .await
                .unwrap_or_else(|_| panic!("{outcome}: parked request must wake promptly"))
                .unwrap();
            match outcome {
                "active" => assert_eq!(entry.unwrap().state, ModelState::Active),
                "error" => assert_eq!(entry.unwrap().state, ModelState::Error),
                _ => assert!(entry.is_none()),
            }
        }
    }
}
