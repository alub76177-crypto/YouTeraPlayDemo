// Sirf download notification ke liye. Koi caching / fetch intercept nahi.
self.addEventListener("notificationclick", (e) => {
  const id = e.notification.data && e.notification.data.id;
  e.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
      if (e.action === "cancel") {
        list.forEach((c) => c.postMessage({ type: "ytp-dl-cancel", id }));
        e.notification.close();
        return undefined;
      }
      return list[0] && list[0].focus();
    })
  );
});
