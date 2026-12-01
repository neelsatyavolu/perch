import { afterAll, beforeAll, expect, test } from "bun:test";
import { repl } from "../src/page/repl";
import { setup } from "./helpers";

let env: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => { env = await setup(); });
afterAll(async () => { await env.teardown(); });

test("a scratch tab that failed to open is tried again on the next call", async () => {
  const tab = await env.browser.newTab(env.site.url("/mail.html"));
  const conn = env.browser.conn;
  const send = conn.send.bind(conn);
  let failures = 2; // the hidden tab, then the window it falls back to
  conn.send = ((method: string, params?: object, sessionId?: string) => {
    if (method === "Target.createTarget" && failures-- > 0) return Promise.reject(new Error("Target.createTarget: no"));
    return send(method, params, sessionId);
  }) as typeof conn.send;
  try {
    await expect(repl(tab, "1 + 1")).rejects.toThrow(/no/);
    expect(await repl(tab, "1 + 1")).toEqual({ result: 2 });
  } finally {
    conn.send = send;
    await tab.close();
  }
});

test("innerText on the copy reads as the drawn page: a line per block, no script text", async () => {
  const html = `<body><nav><a href="#">Home</a><a href="#">Essays</a></nav><script>var hidden = 1;</script><style>p{}</style>
    <h1>Portals</h1><div>Penn State</div><div>Could not   read</div><p hidden>secret</p>
    <table><tr><td>A</td><td>B</td></tr><tr><td>C</td><td>D</td></tr></table><p>One<br>Two</p></body>`;
  const tab = await env.browser.newTab(`data:text/html,${encodeURIComponent(html)}`);
  try {
    const { result } = await repl(tab, "document.body.innerText");
    expect(result).toBe("HomeEssays\nPortals\nPenn State\nCould not read\nA\tB\nC\tD\n\nOne\nTwo");
    expect((await repl(tab, "document.querySelector('h1').innerText")).result).toBe("Portals");
  } finally {
    await tab.close();
  }
});
