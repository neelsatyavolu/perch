// perchbrowser.com: the hero's demo, the theme picker, memory undo and the header's current tab.
// No storage and no network: a picked theme lasts until the page is reloaded.

const root = document.documentElement;
const still = matchMedia("(prefers-reduced-motion: reduce)");
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

/* The hero's demo: the task runs once, then waits for the visitor's answer. */
const STEP_MS = 260;
const TYPE_MS = 540;
const OUTCOMES = {
  sent: "Sent. Maya has your reply, and the planning review is on your calendar for Thursday, 3:00 to 4:00.",
  declined: "I haven't sent it. The draft is still in the reply box if you want to change it.",
};

function startDemo(demo) {
  const steps = [...demo.querySelectorAll(".steps li")];
  const count = demo.querySelector("[data-steps]");
  const draft = demo.querySelector("[data-draft]");
  const state = demo.querySelector(".side-state");
  const head = demo.querySelector("[data-head]");
  const outcome = demo.querySelector("[data-outcome]");
  const again = demo.querySelector("[data-again]");
  const answers = [...demo.querySelectorAll("[data-do]")];
  const text = draft.textContent;

  const rest = () => {
    draft.textContent = text;
    count.textContent = `${steps.length} steps`;
    state.textContent = "Needs you";
    demo.dataset.state = "waiting";
    // A replay started from the keyboard waits on the chat's header, then lands on the answer.
    if (document.activeElement === head) answers[0].focus({ preventScroll: true });
  };

  const type = async () => {
    const ticks = Math.round(TYPE_MS / 30);
    for (let i = 1; i <= ticks; i += 1) {
      draft.textContent = text.slice(0, Math.round((text.length * i) / ticks));
      await wait(30);
    }
  };

  const run = async () => {
    outcome.textContent = "";
    again.hidden = true;
    if (still.matches) return rest();
    steps.forEach((step) => step.classList.remove("in"));
    draft.textContent = "";
    state.textContent = "Working";
    demo.dataset.state = "running";
    root.classList.remove("demo-hold");
    for (const step of steps) {
      await wait(STEP_MS);
      step.classList.add("in");
    }
    await type();
    rest();
  };

  const answer = (choice) => {
    demo.dataset.state = choice;
    outcome.textContent = OUTCOMES[choice];
    again.hidden = false;
    again.focus({ preventScroll: true });
  };

  answers.forEach((button) => {
    button.disabled = false;
    button.addEventListener("click", () => answer(button.dataset.do));
  });
  again.addEventListener("click", () => {
    head.focus({ preventScroll: true });
    run();
  });
  run();
}

/* Themes: the same data-theme and data-accent attributes the app uses. Sakura suggests its own accent. */
const isSakura = (theme) => theme === "sakura" || theme === "yozakura";

function startThemes() {
  const themes = [...document.querySelectorAll("[data-theme-set]")];
  const accents = [...document.querySelectorAll("[data-accent-set]")];
  const match = document.querySelector("[data-match]");
  const light = matchMedia("(prefers-color-scheme: light)");
  const contrast = matchMedia("(prefers-contrast: more)");
  const system = () => (contrast.matches ? "contrast" : light.matches ? "paper" : "ink");

  const mark = () => {
    const theme = root.dataset.theme ?? system();
    const accent = root.dataset.accent ?? "blue";
    themes.forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.themeSet === theme)));
    accents.forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.accentSet === accent)));
  };
  const paint = (change) => {
    const apply = () => { change(); mark(); };
    if (document.startViewTransition && !still.matches) document.startViewTransition(apply);
    else apply();
  };
  const setTheme = (theme) => {
    const was = root.dataset.theme;
    root.dataset.theme = theme;
    if (isSakura(theme)) root.dataset.accent = "sakura";
    else if (isSakura(was) && root.dataset.accent === "sakura") root.dataset.accent = "blue";
  };

  themes.forEach((b) => b.addEventListener("click", () => paint(() => setTheme(b.dataset.themeSet))));
  accents.forEach((b) => b.addEventListener("click", () => paint(() => { root.dataset.accent = b.dataset.accentSet; })));
  match.addEventListener("click", () => {
    paint(() => { delete root.dataset.theme; delete root.dataset.accent; });
    themes.find((b) => b.dataset.themeSet === system())?.focus({ preventScroll: true });
  });
  [...themes, ...accents, match].forEach((b) => { b.disabled = false; });
  light.addEventListener("change", mark);
  contrast.addEventListener("change", mark);
  mark();
}

/* Memory: each change can be undone and redone. */
function startMemory() {
  document.querySelectorAll("[data-undo]").forEach((button) => {
    button.disabled = false;
    button.addEventListener("click", () => {
      const row = button.closest("li");
      const gone = row.classList.toggle("gone");
      button.textContent = gone ? "Redo" : "Undo";
      button.setAttribute("aria-label", `${button.textContent}: ${row.querySelector(".mem-t").textContent}`);
    });
  });
}

/* The header: the section in view wears the pill, and the small menu closes once it is used. */
function startHeader() {
  const tabs = new Map([...document.querySelectorAll(".tabs a")].map((a) => [a.hash.slice(1), a]));
  const sections = [...document.querySelectorAll("main > section")];
  // Sections without a tab of their own belong to the tab before them.
  const owner = { memory: "agent", builtin: "browsing", speed: "developers" };
  const seen = new IntersectionObserver((entries) => entries.filter((e) => e.isIntersecting).forEach(({ target }) => {
    const id = owner[target.id] ?? target.id;
    tabs.forEach((a, key) => (key === id ? a.setAttribute("aria-current", "true") : a.removeAttribute("aria-current")));
  }), { rootMargin: "-40% 0px -59% 0px" });
  sections.forEach((s) => seen.observe(s));

  const more = document.querySelector(".more");
  more.addEventListener("click", (e) => { if (e.target.closest("a")) more.open = false; });
  document.addEventListener("click", (e) => { if (!more.contains(e.target)) more.open = false; });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !more.open) return;
    more.open = false;
    more.querySelector("summary").focus();
  });
}

startDemo(document.getElementById("demo"));
startThemes();
startMemory();
startHeader();

/* Blocks below the first screen rise into place once, the first time they are reached.
   Only this script hides them, so without it, or with Reduce Motion, everything is visible. */
function startRise() {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches || !("IntersectionObserver" in window)) return;
  const easing = getComputedStyle(document.documentElement).getPropertyValue("--ease").trim() || "ease-out";
  const show = (el) => { reach.unobserve(el); el.classList.remove("below"); };
  const reach = new IntersectionObserver((entries) => {
    entries.filter((e) => e.isIntersecting || e.boundingClientRect.top < 0).forEach((e, i) => {
      show(e.target);
      if (!e.isIntersecting) return; // already scrolled past
      e.target.animate({ opacity: [0, 1], translate: ["0 28px", "0 0"] }, { duration: 600, delay: i * 60, easing, fill: "backwards" });
    });
  }, { rootMargin: "0px 0px -8% 0px" });
  document.querySelectorAll(".modes, .mem, .stage, .themes .win, .term").forEach((el) => {
    if (el.getBoundingClientRect().top < innerHeight) return;
    el.classList.add("below");
    reach.observe(el);
  });
  // Tabbing into a block shows it at once.
  document.addEventListener("focusin", (e) => {
    const el = e.target.closest(".below");
    if (el) show(el);
  });
}
startRise();
