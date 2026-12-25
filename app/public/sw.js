/* Shows phone and desktop alerts, and opens the right page when one is tapped. */

self.addEventListener("install", () => self.skipWaiting());

self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  let payload = {};
  try {
    payload = event.data?.json() ?? {};
  } catch {
    // An alert that can't be read still has to show something.
  }
  const tag = payload.tag || `memories-${Date.now()}`;
  event.waitUntil(
    self.registration.showNotification(payload.title || "Memories", {
      body: payload.body || "You have a new notification",
      icon: "/logo.svg",
      badge: "/logo.svg",
      data: { url: payload.url || "/" },
      // The same tag takes the older alert's place instead of stacking up.
      tag,
      renotify: !payload.quiet,
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || "/", self.location.origin);
  const url = target.origin === self.location.origin ? target.href : self.location.origin;
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((windows) => {
      const open = windows.find((w) => new URL(w.url).origin === self.location.origin);
      if (!open) return self.clients.openWindow(url);
      open.navigate(url);
      return open.focus();
    }),
  );
});
