import { Controller } from "@hotwired/stimulus"
import { confirmedEndpointKey } from "controllers/notifications_controller"

export default class extends Controller {
  static targets = [ "pushSubscriptionEndpoint" ]

  async logout(event) {
    await this.#unsubscribeFromWebPush()
    this.element.requestSubmit()
  }

  async #unsubscribeFromWebPush() {
    this.#forgetConfirmedEndpoint()

    if ("serviceWorker" in navigator) {
      const registration = await navigator.serviceWorker.getRegistration(window.location.origin)

      if (registration) {
        const subscription = await registration.pushManager.getSubscription()

        if (subscription) {
          this.pushSubscriptionEndpointTarget.value = subscription.endpoint
          await subscription.unsubscribe()
        }
      }
    }
  }

  // Otherwise signing back in would quietly subscribe this browser again.
  #forgetConfirmedEndpoint() {
    try {
      const account = document.querySelector('meta[name="current-user-id"]')?.content
      localStorage.removeItem(confirmedEndpointKey(account))
    } catch {}
  }
}
