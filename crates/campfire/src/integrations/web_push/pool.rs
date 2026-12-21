//! `WebPush::Pool` (reference/lib/web_push/pool.rb) with the invalid-subscription handler from
//! reference/config/initializers/web_push.rb: up to 50 deliveries at once and 10,000 waiting
//! (more are dropped, like `Concurrent::RejectedExecutionError`, and logged), and one worker that
//! destroys expired or unusable subscriptions in order.
//!
//! Unlike the Ruby pool, a delivery the push service turned away for now (429, 5xx) or that
//! couldn't reach it is retried a few times, a few minutes at most, so a brief outage or rate
//! limit doesn't lose the notification. A retry waits without holding a worker.

use std::fmt::Display;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::time::Duration;

use campfire_db::{Connection, PushPayload, PushSubscription};
use tokio::sync::Semaphore;

use super::{Notification, VapidConfig};
use crate::integrations::net::Network;

/// `Concurrent::ThreadPoolExecutor.new(max_threads: 50, max_queue: 10000)`
const MAX_THREADS: usize = 50;
const MAX_QUEUE: usize = 10_000;
/// Deliveries running or waiting.
const QUEUE_SLOTS: usize = MAX_THREADS + MAX_QUEUE;
/// The waits before each retry of a transient failure. A `Retry-After` longer than the
/// scheduled wait is honoured up to `MAX_RETRY_AFTER`; past that the notification is dropped,
/// since a chat notification that late is no longer worth the push service's patience.
const RETRY_DELAYS: [Duration; 3] = [Duration::from_secs(5), Duration::from_secs(30), Duration::from_secs(120)];
const MAX_RETRY_AFTER: Duration = Duration::from_secs(300);

type Handler = Box<dyn Fn(i64) -> Result<(), String> + Send>;

#[derive(Clone)]
pub struct Pool {
    inner: Arc<Inner>,
}

struct Inner {
    net: Network,
    vapid: VapidConfig,
    runtime: tokio::runtime::Handle,
    running: Semaphore,
    /// A delivery holds one of these until it finishes, or unwinds.
    slots: Arc<Semaphore>,
    /// Deliveries dropped since the queue was last accepting them.
    dropped: AtomicUsize,
    shut_down: AtomicBool,
    /// Wakes deliveries waiting to retry when the pool shuts down.
    shutting_down: tokio::sync::watch::Sender<bool>,
    retry_delays: Vec<Duration>,
    invalidations: Mutex<Option<mpsc::Sender<i64>>>,
    invalidator: Mutex<Option<std::thread::JoinHandle<()>>>,
}

impl Pool {
    /// Call from inside the Tokio runtime deliveries should run on. `invalid_subscription_handler`
    /// is `Push::Subscription.find_by(id:)&.destroy`; it runs on the pool's own thread, so it may
    /// block (e.g. `Database::write_blocking`).
    pub fn new<F, E>(net: Network, vapid: VapidConfig, invalid_subscription_handler: F) -> Self
    where
        F: Fn(i64) -> Result<(), E> + Send + 'static,
        E: Display,
    {
        let handler: Handler = Box::new(move |id| invalid_subscription_handler(id).map_err(|e| e.to_string()));
        let (sender, receiver) = mpsc::channel::<i64>();
        let invalidator = std::thread::Builder::new()
            .name("web_push-invalidation".into())
            .spawn(move || {
                for id in receiver {
                    tracing::info!("Destroying push subscription: {id}");
                    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| handler(id))) {
                        Ok(Ok(())) => {}
                        Ok(Err(message)) => {
                            tracing::error!("Error in WebPush::Pool.invalid_subscription_handler: {message}")
                        }
                        Err(_) => tracing::error!("Error in WebPush::Pool.invalid_subscription_handler: panic"),
                    }
                }
            })
            .expect("spawn the web push invalidation thread");

        Self {
            inner: Arc::new(Inner {
                net,
                vapid,
                runtime: tokio::runtime::Handle::current(),
                running: Semaphore::new(MAX_THREADS),
                slots: Arc::new(Semaphore::new(QUEUE_SLOTS)),
                dropped: AtomicUsize::new(0),
                shut_down: AtomicBool::new(false),
                shutting_down: tokio::sync::watch::Sender::new(false),
                retry_delays: RETRY_DELAYS.to_vec(),
                invalidations: Mutex::new(Some(sender)),
                invalidator: Mutex::new(Some(invalidator)),
            }),
        }
    }

    /// `queue(payload, subscriptions)`: in id order (`find_each`), each subscription's
    /// notification is built here (counting its badge) and delivered on the pool.
    pub fn queue(&self, conn: &Connection, payload: &PushPayload, mut subscriptions: Vec<PushSubscription>) -> campfire_db::Result<()> {
        subscriptions.sort_by_key(|s| s.id);
        for subscription in &subscriptions {
            self.deliver_later(Notification::build(conn, subscription, payload)?);
        }
        Ok(())
    }

    pub fn deliver_later(&self, notification: Notification) {
        let inner = &self.inner;
        if inner.shut_down.load(Ordering::SeqCst) {
            tracing::warn!("WebPush::Pool is shut down, dropping a notification");
            return;
        }
        let Ok(slot) = inner.slots.clone().try_acquire_owned() else {
            if inner.dropped.fetch_add(1, Ordering::SeqCst) == 0 {
                tracing::error!("WebPush::Pool is full, dropping notifications");
            }
            return;
        };
        let dropped = inner.dropped.swap(0, Ordering::SeqCst);
        if dropped > 0 {
            tracing::error!("WebPush::Pool dropped {dropped} notifications while it was full");
        }
        let pool = self.inner.clone();
        inner.runtime.spawn(async move {
            // Released when the delivery finishes, or when Tokio drops the task after a panic.
            let _slot = slot;
            pool.deliver_with_retries(&notification).await;
        });
    }

    /// Waits (up to a second, like `wait_for_termination(1)`) for queued deliveries, then stops
    /// the invalidation worker once it has drained.
    pub async fn shutdown(&self) {
        let inner = &self.inner;
        inner.shut_down.store(true, Ordering::SeqCst);
        inner.shutting_down.send_replace(true);
        // Every slot free means nothing is queued or running.
        let _ = tokio::time::timeout(Duration::from_secs(1), inner.slots.acquire_many(QUEUE_SLOTS as u32)).await;
        inner.invalidations.lock().unwrap().take();
        let worker = inner.invalidator.lock().unwrap().take();
        if let Some(worker) = worker {
            let _ = tokio::task::spawn_blocking(move || worker.join()).await;
        }
    }

    pub fn vapid(&self) -> &VapidConfig {
        &self.inner.vapid
    }

    /// The same pool, retrying after `delays` instead of minutes.
    #[cfg(test)]
    pub fn with_retry_delays(net: Network, vapid: VapidConfig, delays: &[Duration]) -> Self {
        let mut pool = Self::new(net, vapid, |_| -> Result<(), String> { Ok(()) });
        Arc::get_mut(&mut pool.inner).expect("a new pool").retry_delays = delays.to_vec();
        pool
    }

    /// Queued or running deliveries.
    #[cfg(test)]
    pub fn pending(&self) -> usize {
        QUEUE_SLOTS - self.inner.slots.available_permits()
    }
}

impl Inner {
    async fn deliver_with_retries(&self, notification: &Notification) {
        let id = notification.subscription.id;
        let mut retries = self.retry_delays.iter();
        loop {
            let Ok(running) = self.running.acquire().await else { return };
            let result = notification.deliver(&self.net, &self.vapid).await;
            drop(running);
            let error = match result {
                // A provider accepting a request is not a device receipt. Never log the
                // notification itself: it contains message text and subscription keys.
                Ok(Some(status)) => return tracing::debug!(subscription_id = id, status, "Web Push accepted by provider"),
                Ok(None) => return tracing::warn!(subscription_id = id, "Web Push skipped: endpoint validation or DNS failed"),
                Err(error) if error.invalidates_subscription() => return self.invalidate_subscription_later(id),
                Err(error) => error,
            };
            let Some(delay) = retries.next().filter(|_| error.is_transient()).and_then(|delay| retry_delay(*delay, error.retry_after()))
            else {
                return tracing::error!("Error in WebPush::Pool.deliver: {} {}", error.class_name(), error);
            };
            tracing::warn!(
                subscription_id = id,
                delay_ms = delay.as_millis() as u64,
                "Web Push retrying: {} {}",
                error.class_name(),
                error
            );
            if !self.wait_unless_shut_down(delay).await {
                return tracing::warn!(subscription_id = id, "Web Push retry dropped: the pool shut down");
            }
        }
    }

    /// Whether `delay` passed before the pool shut down.
    async fn wait_unless_shut_down(&self, delay: Duration) -> bool {
        let mut shutting_down = self.shutting_down.subscribe();
        tokio::select! {
            _ = tokio::time::sleep(delay) => !*self.shutting_down.borrow(),
            _ = shutting_down.wait_for(|down| *down) => false,
        }
    }

    fn invalidate_subscription_later(&self, id: i64) {
        if let Some(sender) = self.invalidations.lock().unwrap().as_ref() {
            let _ = sender.send(id);
        }
    }
}

/// The wait before a retry: the scheduled one with up to a fifth more, so deliveries turned away
/// together don't come back together, or the push service's `Retry-After` when that's longer.
/// `None` when the push service asked for longer than a notification is worth.
fn retry_delay(scheduled: Duration, retry_after: Option<Duration>) -> Option<Duration> {
    let jittered = scheduled.mul_f64(1.0 + rand::random::<f64>() / 5.0);
    match retry_after {
        Some(asked) if asked > MAX_RETRY_AFTER => None,
        Some(asked) => Some(jittered.max(asked)),
        None => Some(jittered),
    }
}
