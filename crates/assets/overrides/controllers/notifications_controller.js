import { Controller } from "@hotwired/stimulus"
import { post } from "@rails/request.js"
import { pageIsTurboPreview } from "helpers/turbo_helpers"
import { onNextEventLoopTick } from "helpers/timing_helpers"
import { getCookie, setCookie } from "lib/cookie"

// Turbo keeps the module alive between room visits. Share one pending or
// successful check, scoped to this account and this exact browser subscription.
let confirmation
// An endpoint the server said it doesn't have. Subscribing again must replace
// it: the push service may already have told the server it's gone.
let staleEndpoint

export default class extends Controller {
  static values = { subscriptionsUrl: String }
  static targets = [ "notAllowedNotice", "bell", "details" ]
  static classes = [ "attention" ]

  #busy = false
  #isReady = false

  connect() {
    if (pageIsTurboPreview()) return

    if (this.hasBellTarget) this.#pulseBellButton()
    document.addEventListener("visibilitychange", this.#checkWhenVisible)
    this.#check()
  }

  disconnect() {
    document.removeEventListener("visibilitychange", this.#checkWhenVisible)
  }

  // An installed app is often resumed rather than reloaded, and the push
  // service may have rotated its endpoint while it was in the background.
  #checkWhenVisible = () => {
    if (document.visibilityState === "visible" && !this.#busy) this.#check()
  }

  async #check() {
    if (!this.#allowed || Notification.permission !== "granted") return this.#showBellAlert()

    try {
      const registration = await this.#serviceWorkerRegistration
      const subscription = await registration?.pushManager?.getSubscription()
      if (!subscription) {
        // Permission still stands, but the browser dropped the subscription the
        // server had confirmed for this account here: replace it.
        if (this.#confirmedEndpoint) return await this.#resync(() => this.#subscribe())
        return this.#showBellAlert()
      }
      if (!this.#usesCurrentKey(subscription)) return this.#retry()

      const account = this.#account
      const body = this.#extractJsonPayloadAsString(subscription)
      if (confirmation?.account !== account || confirmation?.body !== body) {
        const check = { account, body, result: this.#verify(body) }
        confirmation = check
        check.result.then(confirmed => {
          if (!confirmed && confirmation === check) confirmation = undefined
        })
      }
      const check = confirmation
      const confirmed = await check.result
      if (this.#busy || !this.element.isConnected) return
      if (confirmed && confirmation === check) {
        this.#confirmedEndpoint = subscription.endpoint
        this.#ready()
      } else if (confirmed === null && !confirmation) {
        this.#retry()
      } else if (confirmed === false && !confirmation) {
        // A different endpoint from the one the server confirmed means the push
        // service rotated it. The same one means the server let it go (the user
        // removed this device, or it expired), and only a tap brings it back.
        const saved = this.#confirmedEndpoint
        if (saved && saved !== subscription.endpoint) return await this.#resync(() => subscription)
        staleEndpoint = subscription.endpoint
        this.#retry()
      }
    } catch {
      this.#retry()
    }
  }

  async #resync(subscriptionFor) {
    if (this.#busy) return
    this.#busy = true
    try {
      if (await this.#save(await subscriptionFor())) this.#ready()
      else this.#retry()
    } catch {
      this.#retry()
    } finally {
      this.#busy = false
    }
  }

  // Whether the server has this subscription, or null when it couldn't say.
  async #verify(body) {
    try {
      const response = await post(this.subscriptionsUrlValue + "?verify=1", { body, responseKind: "json" })
      if (!response.ok || response.redirected) return null
      return (await response.json).registered === true
    } catch {
      return null
    }
  }

  async attemptToSubscribe() {
    if (this.#busy) return
    this.#busy = true
    try {
      if (!this.#allowed || Notification.permission === "denied") return this.#revealNotAllowedNotice()
      if (Notification.permission !== "granted" && await Notification.requestPermission() !== "granted") {
        return this.#revealNotAllowedNotice()
      }

      if (await this.#save(await this.#subscribe())) this.#ready()
      else this.#retry()
    } catch {
      this.#retry()
    } finally {
      this.#busy = false
      if (this.hasBellTarget) this.#endFirstRun()
    }
  }

  async #subscribe() {
    let registration = await this.#serviceWorkerRegistration
    if (!registration) {
      await this.#registerServiceWorker()
      registration = await navigator.serviceWorker.ready
    }
    const manager = registration.pushManager
    const key = this.#vapidPublicKey
    if (!key.length) return null
    const existing = await manager.getSubscription()
    // Changing application server keys requires a new subscription, and so
    // does an endpoint the server let go. Only replace one on a tap or after
    // the browser lost it, never for an HTTP or network failure.
    if (existing && (!this.#usesCurrentKey(existing) || existing.endpoint === staleEndpoint)) await existing.unsubscribe()
    return manager.subscribe({ userVisibleOnly: true, applicationServerKey: key })
  }

  async #save(subscription) {
    if (!subscription) return false
    const body = this.#extractJsonPayloadAsString(subscription)
    const response = await post(this.subscriptionsUrlValue, { body, responseKind: "turbo-stream" })
    if (!response.ok || response.redirected) return false

    confirmation = { account: this.#account, body, result: Promise.resolve(true) }
    this.#confirmedEndpoint = subscription.endpoint
    if (staleEndpoint === subscription.endpoint) staleEndpoint = undefined
    return true
  }

  get #account() {
    return document.querySelector('meta[name="current-user-id"]')?.content
  }

  // The endpoint the server last confirmed for this account in this browser.
  // Signing out clears it (sessions_controller.js), so nothing comes back on its own.
  get #confirmedEndpoint() {
    try {
      return localStorage.getItem(confirmedEndpointKey(this.#account))
    } catch {
      return null
    }
  }

  set #confirmedEndpoint(endpoint) {
    try {
      localStorage.setItem(confirmedEndpointKey(this.#account), endpoint)
    } catch {}
  }

  #usesCurrentKey(subscription) {
    const key = this.#vapidPublicKey
    if (!key.length) return false
    const current = subscription.options?.applicationServerKey
    if (!current) return true
    const bytes = new Uint8Array(current)
    return bytes.length === key.length && bytes.every((byte, i) => byte === key[i])
  }

  #ready() {
    if (this.#isReady) return
    this.#isReady = true
    onNextEventLoopTick(() => {
      if (this.element.isConnected) this.dispatch("ready")
    })
  }

  #retry() {
    this.#isReady = false
    if (!this.hasBellTarget) return
    this.#showBellAlert()
    this.bellTarget.title = "Reconnect notifications on this device"
    this.bellTarget.setAttribute("aria-label", this.bellTarget.title)
  }

  get #allowed() {
    return navigator.serviceWorker && window.Notification
  }

  get #serviceWorkerRegistration() {
    return navigator.serviceWorker.getRegistration(window.location.origin)
  }

  #registerServiceWorker() {
    return navigator.serviceWorker.register("/service-worker.js")
  }

  #revealNotAllowedNotice() {
    this.notAllowedNoticeTarget.showModal()
    this.#openSingleOption()
  }

  #openSingleOption() {
    const visibleElements = this.detailsTargets.filter(item => !this.#isHidden(item))

    if (visibleElements.length === 1) {
      this.detailsTargets.forEach(item => item.toggleAttribute("open", item === visibleElements[0]))
    }
  }

  #showBellAlert() {
    if (!this.hasBellTarget) return
    this.bellTarget.querySelectorAll("img").forEach((img, i) => img.hidden = i === 0)
  }

  #pulseBellButton() {
    if (!this.#hasSeenFirstRun) {
      this.bellTarget.classList.add(this.attentionClass)
    }
  }

  #endFirstRun() {
    this.bellTarget.classList.remove(this.attentionClass)
    this.#markFirstRunSeen()
  }

  get #vapidPublicKey() {
    const encodedVapidPublicKey = document.querySelector('meta[name="vapid-public-key"]').content
    return this.#urlBase64ToUint8Array(encodedVapidPublicKey)
  }

  get #hasSeenFirstRun() {
    if (this.#isPWA) {
      return getCookie("notifications-pwa-first-run-seen")
    } else {
      return getCookie("notifications-first-run-seen")
    }
  }

  #markFirstRunSeen = (event) => {
    if (this.#isPWA) {
      setCookie("notifications-pwa-first-run-seen", true)
    } else {
      setCookie("notifications-first-run-seen", true)
    }
  }

  #extractJsonPayloadAsString(subscription) {
    const { endpoint, keys: { p256dh, auth } } = subscription.toJSON()
    return JSON.stringify({ push_subscription: { endpoint, p256dh_key: p256dh, auth_key: auth } })
  }

  // VAPID public key comes encoded as base64 but service worker registration needs it as a Uint8Array
  #urlBase64ToUint8Array(base64String) {
    const padding = "=".repeat((4 - base64String.length % 4) % 4)
    const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/")

    const rawData = window.atob(base64)
    const outputArray = new Uint8Array(rawData.length)

    for (let i = 0; i < rawData.length; ++i) {
      outputArray[i] = rawData.charCodeAt(i)
    }

    return outputArray
  }

  #isHidden(item) {
    return (item.offsetParent === null)
  }

  get #isPWA() {
    return window.matchMedia("(display-mode: standalone)").matches
  }
}

export function confirmedEndpointKey(account) {
  return `push-subscription-confirmed:${account}`
}
