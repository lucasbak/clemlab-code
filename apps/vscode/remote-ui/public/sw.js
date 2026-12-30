/*
 * Clemlab Code Remote service worker.
 *
 * Its only job is Web Push: show the notification the host encrypted to this
 * subscription, and focus (or open) the app when one is tapped. It is served
 * from the extension host's remote UI directory, so it is plain JS with no
 * build step and no dependencies.
 */

self.addEventListener("install", () => {
	self.skipWaiting()
})

self.addEventListener("activate", (event) => {
	event.waitUntil(self.clients.claim())
})

// Where the app lives: `/` when the extension's bridge serves it, `/code/app/` when
// the platform does (ADR-0037). Icons and the default click target are relative to it.
const app = new URL("./", self.location.href)

self.addEventListener("push", (event) => {
	let payload = {}
	try {
		payload = event.data ? event.data.json() : {}
	} catch {
		payload = { title: "Clemlab Code", body: event.data ? event.data.text() : "" }
	}
	const title = payload.title || "Clemlab Code"
	const options = {
		body: payload.body || "",
		// Same task -> same tag: a newer notification replaces the older one
		// instead of stacking up on the lock screen.
		tag: payload.tag || undefined,
		renotify: Boolean(payload.tag),
		icon: new URL("icon.png", app).href,
		badge: new URL("icon.png", app).href,
		data: { url: payload.url ? new URL(payload.url, app).href : app.href },
	}
	event.waitUntil(self.registration.showNotification(title, options))
})

self.addEventListener("notificationclick", (event) => {
	event.notification.close()
	const target = event.notification.data?.url || app.href
	event.waitUntil(
		self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
			for (const client of clients) {
				if (client.url.startsWith(self.location.origin)) {
					// Focus the existing tab (or the installed app window) instead of
					// opening a second copy.
					if ("navigate" in client && client.url !== target) {
						return client
							.navigate(target)
							.then(() => client.focus())
							.catch(() => client.focus())
					}
					return client.focus()
				}
			}
			return self.clients.openWindow(target)
		}),
	)
})
