// Applies the saved theme before first paint (no flash). Default: follow prefers-color-scheme.
(function () {
  try {
    var t = localStorage.getItem("theme");
    if (t === "light" || t === "dark") document.documentElement.setAttribute("data-theme", t);
  } catch (e) {
    /* storage unavailable */
  }
})();
