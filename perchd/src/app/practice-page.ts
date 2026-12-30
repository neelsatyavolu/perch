/**
 * The tour's practice page: a pizza order the agent can really fill in and, once the person says
 * yes, really place. perchd serves it on this Mac, so the tour works offline and depends on nobody
 * else's site. Its button is an ordinary "Place order", so the approval it brings up is the real one.
 *
 * Nothing leaves the page: the form is handled by its own script, and the policy allows no requests.
 */

import { createHash } from "node:crypto";

/** The path reads as the last step of a checkout, which is what a real order page looks like to Guard. */
export const PRACTICE_PATH = "/practice/checkout/review";

const SCRIPT = `
const form = document.forms[0], total = document.getElementById("total"), receipt = document.getElementById("receipt");
const sum = () => {
  const size = Number(form.elements.size.selectedOptions[0].dataset.price);
  const toppings = form.querySelectorAll("[name=topping]:checked").length * 2;
  total.textContent = "$" + (size + toppings).toFixed(2);
};
form.addEventListener("input", sum);
form.addEventListener("submit", (e) => {
  e.preventDefault();
  form.hidden = true;
  receipt.hidden = false;
  receipt.querySelector("h2").focus();
});
sum();
`;

const STYLE = `
:root { color-scheme: light dark; --bg: #F7F5EF; --card: #FFFFFF; --ink: #16161A; --mute: #676667; --hair: rgba(22,22,26,0.12); --btn: #16161A; --btn-ink: #F7F5EF; }
@media (prefers-color-scheme: dark) { :root { --bg: #141413; --card: #1F1F1D; --ink: #F2F0EA; --mute: #A3A19C; --hair: rgba(242,240,234,0.14); --btn: #F2F0EA; --btn-ink: #0E0E0D; } }
* { box-sizing: border-box; }
body { margin: 0; padding: 40px 24px; background: var(--bg); color: var(--ink); font: 15px/1.5 -apple-system, system-ui, sans-serif; -webkit-font-smoothing: antialiased; }
main { max-width: 480px; margin: 0 auto; display: grid; gap: 20px; }
h1 { margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.02em; text-wrap: balance; }
h2 { margin: 0 0 4px; font-size: 18px; font-weight: 600; }
h2:focus { outline: none; }
p { margin: 0; color: var(--mute); text-wrap: pretty; }
form, #receipt { padding: 20px; border-radius: 16px; background: var(--card); box-shadow: 0 0 0 1px var(--hair); }
form { display: grid; gap: 16px; }
[hidden] { display: none; }
label, legend { font-size: 13px; color: var(--mute); }
label.field { display: grid; gap: 6px; }
input:not([type=checkbox]), select { width: 100%; height: 40px; padding: 0 12px; border: 1px solid var(--hair); border-radius: 8px; background: transparent; color: var(--ink); font: inherit; }
fieldset { margin: 0; padding: 0; border: 0; display: flex; flex-wrap: wrap; gap: 8px 20px; }
legend { margin-bottom: 6px; padding: 0; }
.check { display: inline-flex; align-items: center; gap: 8px; min-height: 28px; font-size: 15px; color: var(--ink); }
.check input { width: 16px; height: 16px; margin: 0; accent-color: var(--ink); }
.total { display: flex; justify-content: space-between; padding-top: 16px; border-top: 1px solid var(--hair); font-weight: 600; font-variant-numeric: tabular-nums; }
button { height: 44px; border: 0; border-radius: 8px; background: var(--btn); color: var(--btn-ink); font: inherit; font-weight: 600; }
:focus-visible { outline: 2px solid #4C8DFF; outline-offset: 2px; }
`;

const field = (name: string, label: string, type: string) => `<label class="field">${label}<input name="${name}" type="${type}" autocomplete="off"></label>`;
const size = (label: string, price: number, selected = false) => `<option data-price="${price}"${selected ? " selected" : ""}>${label}, $${price}</option>`;
const topping = (name: string) => `<label class="check"><input type="checkbox" name="topping" value="${name}">${name}</label>`;

const HTML = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<title>Practice pizza order</title>
<style>${STYLE}</style>
<main>
  <header>
    <h1>Practice pizza order</h1>
    <p>This page is part of Perch and lives on this Mac. Nothing you order here is real, and nothing is charged.</p>
  </header>
  <form>
    ${field("name", "Name", "text")}
    ${field("phone", "Phone", "tel")}
    <label class="field">Size<select name="size">${size("Small", 12)}${size("Medium", 15, true)}${size("Large", 18)}</select></label>
    <fieldset><legend>Toppings, $2 each</legend>${["Mushrooms", "Onion", "Olives", "Pepperoni"].map(topping).join("")}</fieldset>
    ${field("time", "Delivery time", "time")}
    <div class="total"><span>Order total</span><span id="total">$15.00</span></div>
    <button>Place order</button>
  </form>
  <section id="receipt" hidden>
    <h2 tabindex="-1">Practice order placed</h2>
    <p>Perch pressed the button only after you said yes. No pizza is coming, and nothing was charged.</p>
  </section>
</main>
<script>${SCRIPT}</script>
</html>`;

const hash = (text: string) => `'sha256-${createHash("sha256").update(text).digest("base64")}'`;

export function practicePage(): Response {
  return new Response(HTML, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": `default-src 'none'; script-src ${hash(SCRIPT)}; style-src ${hash(STYLE)}; form-action 'none'; base-uri 'none'; frame-ancestors 'none'`,
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    },
  });
}
