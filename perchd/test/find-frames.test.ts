import { afterAll, beforeAll, expect, test } from "bun:test";
import { click, waitFor } from "../src/page/actions";
import { find } from "../src/page/find";
import { refsFor } from "../src/page/refs";
import { snapshot } from "../src/page/snapshot";
import { wheelScroll } from "../src/page/scrolling";
import { setup } from "./helpers";

let env: Awaited<ReturnType<typeof setup>>;
let outer: ReturnType<typeof Bun.serve>;
let inner: ReturnType<typeof Bun.serve>;
const html = (body: string) => new Response(`<!doctype html>${body}`, { headers: { "content-type": "text/html" } });
beforeAll(async () => {
  env = await setup();
  inner = Bun.serve({ port: 0, fetch: () => html(`<button onclick="this.textContent='Paid'">Pay in frame</button>`) });
  outer = Bun.serve({
    port: 0,
    fetch: () =>
      html(`<button>Main one</button><div id="host"></div><iframe srcdoc="<button onclick=&quot;this.textContent='Saved'&quot;>Save in frame</button>"></iframe>
        <iframe src="http://localhost:${inner.port}/"></iframe><script>host.attachShadow({mode:'open'}).innerHTML='<button>In shadow</button>'</script>`),
  });
});
afterAll(async () => {
  await env.teardown();
  outer.stop(true);
  inner.stop(true);
});

test("find reaches shadow roots, embedded frames and frames from other sites, and their refs work", async () => {
  const tab = await env.browser.newTab(`http://127.0.0.1:${outer.port}/`);
  await tab.settle();
  expect((await find(tab, { role: "button", name: "In shadow" })).length).toBe(1);
  for (const [name, after] of [["Save in frame", "Saved"], ["Pay in frame", "Paid"]] as const) {
    const [hit] = await find(tab, { role: "button", name });
    expect(hit?.name).toBe(name);
    expect(await click(tab, refsFor(tab), hit!.ref)).toMatchObject({ ok: true });
    expect((await find(tab, { role: "button", name: after })).length).toBe(1);
  }
  expect((await find(tab, { role: "button", name: "", contains: false })).map((f) => f.name).sort()).toEqual(["In shadow", "Main one", "Paid", "Saved"]);
  await tab.close();
});

test("find answers at once when a frame from another site is hidden or out of view, and reads the one out of view", async () => {
  for (const [style, names] of [["display:none", ["Main"]], ["display:block;margin-top:9000px", ["Main", "Pay in frame"]]] as const) {
    const page = Bun.serve({ port: 0, fetch: () => html(`<button>Main</button><iframe style="${style}" src="http://localhost:${inner.port}/"></iframe>`) });
    const tab = await env.browser.newTab(`http://127.0.0.1:${page.port}/`);
    await tab.settle();
    const started = performance.now();
    expect((await find(tab, { role: "button" })).map((f) => f.name)).toEqual([...names]);
    expect(performance.now() - started).toBeLessThan(2000);
    await tab.close();
    page.stop(true);
  }
}, 15_000);

test("wait_for sees text in shadow roots and frames, however it is spaced or capitalized, and calls it gone only when it is", async () => {
  const tab = await env.browser.newTab(`http://127.0.0.1:${outer.port}/`);
  await tab.settle();
  await tab.evaluate(`document.body.insertAdjacentHTML('beforeend', '<p style="text-transform:uppercase">Order&nbsp;placed</p>'); host.shadowRoot.innerHTML += '<style>.hush{}</style><p style="display:none">Hidden note</p>'; true`);
  for (const text of ["In shadow", "Save in frame", "Pay in frame", "Order placed"]) {
    expect(await waitFor(tab, { text, timeoutMs: 1000 })).toMatchObject({ ok: true });
    expect(await waitFor(tab, { text, gone: true, timeoutMs: 300 })).toMatchObject({ ok: false });
  }
  for (const text of ["Hidden note", ".hush"]) expect(await waitFor(tab, { text, timeoutMs: 300 })).toMatchObject({ ok: false });
  await tab.close();
}, 15_000);

test("a page with a frame from another site settles as soon as the frame has loaded", async () => {
  const slow = Bun.serve({ port: 0, fetch: async () => (await Bun.sleep(700), html("<button>Late button</button>")) });
  const tab = await env.browser.newTab(`http://127.0.0.1:${outer.port}/`);
  await tab.settle();
  const timed = async () => {
    const started = performance.now();
    await tab.settle();
    return performance.now() - started;
  };
  try {
    await tab.navigate(`http://127.0.0.1:${outer.port}/?again`);
    expect(await timed()).toBeLessThan(1500);
    // One added later is still waited for, so its content is there to read.
    await tab.evaluate(`document.body.insertAdjacentHTML('beforeend', '<iframe src="http://localhost:${slow.port}/"></iframe>'); true`);
    expect(await timed()).toBeLessThan(2200);
    expect((await find(tab, { role: "button", name: "Late button" })).length).toBe(1);
    // A frame taken away while it loads is not waited for.
    await tab.evaluate(`document.body.insertAdjacentHTML('beforeend', '<iframe id="gone" src="http://localhost:${slow.port}/?2"></iframe>'); setTimeout(() => gone.remove(), 150); true`);
    expect(await timed()).toBeLessThan(1500);
  } finally {
    await tab.close();
    slow.stop(true);
  }
}, 20_000);

test("find never lists the choices of a saved-card dropdown or what a card field holds, in the page or in a frame", async () => {
  const card = `<select aria-label="Saved card" autocomplete="cc-number"><option value="a">4111 1111 1111 1111</option></select><select aria-label="Month" autocomplete="cc-exp-month"><option>07</option></select><select aria-label="Size"><option>Medium</option></select><input aria-label="Card" autocomplete="cc-number" value="5500 0000 0000 0004">`;
  const shop = Bun.serve({ port: 0, fetch: () => html(card) });
  const tab = await env.browser.newTab(`http://127.0.0.1:${shop.port}/`);
  await tab.evaluate(`document.body.insertAdjacentHTML('beforeend', '<iframe src="http://localhost:${shop.port}/"></iframe>'); true`);
  await tab.settle();
  const all = JSON.stringify([...(await find(tab, {})), ...(await find(tab, { role: "option" })), ...(await find(tab, { name: "4111", contains: true })), ...(await find(tab, { name: "5500", contains: true }))]);
  expect(all).not.toMatch(/4111|5500/);
  expect((await find(tab, { role: "option" })).map((f) => f.name).sort()).toEqual(["07", "07", "Medium", "Medium"]);
  // A dropdown seen as secret once stays so after the page drops the marking.
  await tab.evaluate(`document.querySelector('[aria-label="Saved card"]').removeAttribute('autocomplete'); true`);
  expect(JSON.stringify(await find(tab, { role: "option" }))).not.toMatch(/4111/);
  await tab.close();
  shop.stop(true);
});

test("wait_for does not count text in a frame or component that is not shown", async () => {
  const tab = await env.browser.newTab(`http://127.0.0.1:${outer.port}/`);
  await tab.evaluate(`document.querySelectorAll('iframe').forEach((f) => (f.style.display = 'none')); host.style.display = 'none'; true`);
  await tab.settle();
  for (const text of ["In shadow", "Save in frame", "Pay in frame"]) expect(await waitFor(tab, { text, timeoutMs: 300 })).toMatchObject({ ok: false });
  await tab.close();
});

test("a scroll already at the end waits for a list that is loading", async () => {
  const list = Bun.serve({ port: 0, fetch: async (req) => (new URL(req.url).pathname === "/more" ? (await Bun.sleep(900), html("<div style='height:900px'>more</div>")) : html("<p>short</p>")) });
  const tab = await env.browser.newTab(`http://127.0.0.1:${list.port}/`);
  await tab.settle();
  await tab.evaluate(`fetch('/more').then((r) => r.text()).then((t) => document.body.insertAdjacentHTML('beforeend', t)); true`);
  expect(await wheelScroll(tab, 500)).toContain("more content loaded at the end");
  await tab.close();
  list.stop(true);
});

test("names never carry a card number in another spacing, a code typed one digit a box, or a saved card's own label", async () => {
  const digits = [7, 3, 9, 1, 5, 8].map((d) => `<input autocomplete="one-time-code" value="${d}">`).join("");
  const page = `<h2>Card <input autocomplete="cc-number" value="4111111111111111"></h2><a href="/c">Pay with 4111-1111 1111 1111</a><h3>Code ${digits}</h3>
    <select aria-label="Saved" autocomplete="cc-number"><option aria-label="Visa ending 4242">Personal</option></select><p>Order 739158001 of 5 items</p>`;
  const shop = Bun.serve({ port: 0, fetch: () => html(page) });
  const tab = await env.browser.newTab(`http://127.0.0.1:${shop.port}/`);
  const seen = (await snapshot(tab)).text + JSON.stringify(await find(tab, {}));
  expect(seen).not.toMatch(/4111|4242|7\s*3\s*9\s*1\s*5\s*8(?!\d)/);
  expect(seen).toContain("Order 739158001 of 5 items");
  await tab.close();
  shop.stop(true);
});

test("a secret field the page has removed does not stop the others from being hidden", async () => {
  const shop = Bun.serve({ port: 0, fetch: () => html(`<div id=a><input autocomplete="cc-number" value="5500000000000004"></div><h2>Card <input autocomplete="cc-number" value="4111111111111111"></h2>`) });
  const tab = await env.browser.newTab(`http://127.0.0.1:${shop.port}/`);
  await snapshot(tab);
  await tab.evaluate("a.remove(); true");
  await tab.send("HeapProfiler.collectGarbage");
  expect((await snapshot(tab)).text).not.toMatch(/4111/);
  expect(JSON.stringify(await find(tab, {}))).not.toMatch(/4111/);
  await tab.close();
  shop.stop(true);
});

test("wait_for does not count the text of a body or a wrapper that is not shown", async () => {
  const tab = await env.browser.newTab(`http://127.0.0.1:${outer.port}/`);
  await tab.evaluate(`document.body.innerHTML = '<div id=hidden style="display:none"></div>'; hidden.attachShadow({ mode: 'open' }).innerHTML = '<div style="display:contents">Wrapped text</div>'; true`);
  expect(await waitFor(tab, { text: "Wrapped text", timeoutMs: 300 })).toMatchObject({ ok: false });
  await tab.evaluate(`document.body.innerHTML = 'Body text'; document.body.style.display = 'none'; true`);
  expect(await waitFor(tab, { text: "Body text", timeoutMs: 300 })).toMatchObject({ ok: false });
  await tab.close();
});
