    (function () {
      function forceCloseDrawer() {
        const d = document.getElementById("sideDrawer");
        const b = document.getElementById("drawerBackdrop");
        if (d) {
          d.style.transition = "none";
          d.classList.remove("open");
          d.setAttribute("aria-hidden", "true");
          void d.offsetWidth;
          d.style.transition = "";
        }
        if (b) {
          b.style.transition = "none";
          b.classList.remove("open");
          void b.offsetWidth;
          b.style.transition = "";
        }
        document.body.style.overflow = "";
      }
      window.addEventListener("pageshow", forceCloseDrawer);
      window.addEventListener("pagehide", forceCloseDrawer);
      document.addEventListener("visibilitychange", () => { if (!document.hidden) forceCloseDrawer(); });
      document.addEventListener("DOMContentLoaded", () => {
        forceCloseDrawer();
        document.querySelectorAll(".drawer-item[data-nav]").forEach((el) => {
          const url = el.dataset.nav;
          el.addEventListener("click", (e) => {
              e.preventDefault();
              forceCloseDrawer();
              requestAnimationFrame(() => { window.location.href = url; });
            });
        });
      });
    })();
    

// Drawer items that open an external link (previously onclick="window.open(...)")
document.querySelectorAll(".drawer-item[data-open]").forEach((el) => {
  el.addEventListener("click", () => { window.open(el.dataset.open, "_blank", "noopener"); });
});
