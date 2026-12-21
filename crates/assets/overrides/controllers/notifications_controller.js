import { Controller } from "@hotwired/stimulus"
import { post } from "@rails/request.js"
import { pageIsTurboPreview } from "helpers/turbo_helpers"
import { onNextEventLoopTick } from "helpers/timing_helpers"
import { getCookie, setCookie } from "lib/cookie"

// Turbo keeps the module alive between room visits. Share one pending or
// successful check, scoped to this account and this exact browser subscription.
let confirmation

export default class extends Controller {
  static values = { subscriptionsUrl: String }
  static targets = [ "notAllowedNotice", "bell", "details" ]
  static classes = [ "attention" ]

  #busy = false

  async connect() {
    if (pageIsTurboPreview()) return

    if (this.hasBellTarget) this.#pulseBellButton()
    if (!this.#allowed || Notification.permission !== "granted") return this.#showBellAlert()

    try {
      const registration = await this.#serviceWorkerRegistration
      const subscription = await registration?.pushManager?.getSubscription()
      if (!subscription) return this.#showBellAlert()
      if (!this.#usesCurrentKey(subscription)) return this.#retry()

      const account = document.querySelector('meta[name="current-user-id"]')?.content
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
      if (confirmed && confirmation === check) this.#ready()
      else if (!confirmed && !confirmation) this.#retry()
    } catch {
      this.#retry()
    }
  }

  async #verify(body) {
    try {
      const response = await post(this.subscriptionsUrlValue + "?verify=1", { body, responseKind: "json" })
      return response.ok && !response.redirected && (await response.json).registered === true
    } catch {
      return false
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

      let registration = await this.#serviceWorkerRegistration
      if (!registration) {
        await this.#registerServiceWorker()
        registration = await navigator.serviceWorker.ready
      }
      const manager = registration.pushManager
      const key = this.#vapidPublicKey
      if (!key.length) return this.#retry()
      const existing = await manager.getSubscription()
      // Changing application server keys requires a new subscription. Only do
      // this on a deliberate click, never for an HTTP or network failure.
      if (existing && !this.#usesCurrentKey(existing)) await existing.unsubscribe()
      const subscription = await manager.subscribe({ userVisibleOnly: true, applicationServerKey: key })
      const body = this.#extractJsonPayloadAsString(subscription)
      const response = await post(this.subscriptionsUrlValue, { body, responseKind: "turbo-stream" })
      if (!response.ok || response.redirected) return this.#retry()

      const account = document.querySelector('meta[name="current-user-id"]')?.content
      confirmation = { account, body, result: Promise.resolve(true) }
      this.#ready()
    } catch {
      this.#retry()
    } finally {
      this.#busy = false
      if (this.hasBellTarget) this.#endFirstRun()
    }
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
    onNextEventLoopTick(() => {
      if (this.element.isConnected) this.dispatch("ready")
    })
  }

  #retry() {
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
