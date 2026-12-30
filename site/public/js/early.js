// Runs before first paint, so the hero's demo starts from its first step instead of flashing its last.
// The class comes off again if site.js never takes over, so nothing stays hidden.
if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
  const root = document.documentElement;
  root.classList.add("demo-hold");
  setTimeout(() => root.classList.remove("demo-hold"), 4000);
}
