// No caches and no fetch handler, so a new version can take over at once: an updated push
// handler shouldn't wait for every open window to close.
self.addEventListener("install", () => self.skipWaiting())
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()))

// Every push must show a notification, whatever it carries: Chrome throttles or revokes push
// for origins whose pushes show nothing. waitUntil is called before anything is awaited.
self.addEventListener("push", (event) => {
  event.waitUntil(receive(event.data))
})

async function receive(data) {
  const { title, options } = notificationFrom(data)
  await Promise.allSettled([ self.registration.showNotification(title, options), updateBadgeCount(options) ])
}

function notificationFrom(data) {
  try {
    const { title, options } = data.json()
    if (typeof title === "string" && title.length && options?.data?.path) return { title, options }
  } catch {}
  return { title: "Campfire", options: { body: "New message", data: { path: "/" } } }
}

// A push it couldn't read leaves the badge as it was.
async function updateBadgeCount({ data }) {
  if ("badge" in data) return self.navigator.setAppBadge?.(data.badge || 0)
}

// Push services rotate endpoints. Save the new one straight away; the page also checks its
// subscription with the server whenever it's opened, which covers browsers that never fire this.
self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(saveSubscription(event).catch(() => {}))
})

async function saveSubscription({ oldSubscription, newSubscription }) {
  const applicationServerKey = oldSubscription?.options?.applicationServerKey
  const subscription = newSubscription ??
    (applicationServerKey && await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey }))
  if (!subscription) return

  const { endpoint, keys: { p256dh, auth } } = subscription.toJSON()
  await fetch(new URL("users/me/push_subscriptions", self.registration.scope), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ push_subscription: { endpoint, p256dh_key: p256dh, auth_key: auth } })
  })
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close()

  const url = new URL(event.notification.data?.path || "/", self.location.origin).href
  event.waitUntil(openURL(url))
})

// Reuse an open Campfire window rather than stacking new ones.
async function openURL(url) {
  const clients = await self.clients.matchAll({ type: "window" })
  const client = clients.find((client) => client.focused) ?? clients[0]

  try {
    if (client) return await (await client.focus()).navigate(url)
  } catch {}
  await self.clients.openWindow(url)
}
