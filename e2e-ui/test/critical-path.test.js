import { execFileSync } from "node:child_process";

/**
 * Critical path, driven through the real UI (WebView2) against the real Rust
 * backend — no IPC mocks: create connection → connect → open table →
 * Ctrl+click an FK cell → assert the referenced table opens pre-filtered.
 *
 * Requires the e2e PG container (see memory/e2e-pg-container-fixture.md):
 * ymd-e2e-pg on 15432 with testuser/testpass/testdb.
 */

const SEED_SQL = `
CREATE SCHEMA IF NOT EXISTS app;
CREATE TABLE IF NOT EXISTS app.users (
  id SERIAL PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  score DOUBLE PRECISION,
  active BOOLEAN NOT NULL DEFAULT true,
  meta JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Drop+create (not IF NOT EXISTS): the FK constraint on user_id is what the
-- ctrl+click test asserts; a stale table without it would silently no-op.
DROP TABLE IF EXISTS app.orders;
CREATE TABLE app.orders (
  id SERIAL PRIMARY KEY,
  user_id INT NOT NULL REFERENCES app.users(id),
  total NUMERIC
);
DELETE FROM app.orders;
DELETE FROM app.users;
INSERT INTO app.users (email, active, score) VALUES
  ('a@x.com', true, 9.1), ('b@x.com', false, 5.0), ('c@x.com', true, 7.7);
INSERT INTO app.orders (user_id, total)
SELECT u.id, v.total FROM app.users u
JOIN (VALUES ('a@x.com', 10.5), ('b@x.com', 20.0), ('a@x.com', 30.25)) AS v(email, total)
  ON v.email = u.email;
`;

function seed() {
  execFileSync(
    "docker",
    ["exec", "ymd-e2e-pg", "psql", "-h", "127.0.0.1", "-p", "15432",
     "-U", "testuser", "-d", "testdb", "-c", SEED_SQL],
    { stdio: "pipe" },
  );
}

/** Milestone log so a hang shows the last step reached. */
async function step(name, fn) {
  console.log(`>> ${name}`);
  const out = await fn();
  console.log(`<< ${name}`);
  return out;
}

/** W3C element reference for use as an actions origin. */
async function ref(el) {
  const id = await el.elementId; // property may be a promise in wdio types
  if (!id) throw new Error("element has no elementId");
  return { "element-6066-11e4-a52e-4f735466cecf": id };
}

/** Delete every E2E-UI connection via right-click menu (idempotent runs). */
async function deleteAllE2eUi() {
  for (let i = 0; i < 6; i++) {
    const names = await $$("span=E2E-UI");
    if (names.length === 0) return;
    const before = names.length;
    const origin = await ref(names[0]);
    await browser.performActions([
      {
        type: "pointer",
        id: "p",
        parameters: { pointerType: "mouse" },
        actions: [
          { type: "pointerMove", duration: 0, origin, x: 20, y: 8 },
          { type: "pointerDown", button: 2 },
          { type: "pointerUp", button: 2 },
        ],
      },
    ]);
    await browser.releaseActions();
    await $("button=Delete connection").click();
    // unhandledPromptBehavior:'accept' auto-confirms the native dialog
    await browser.waitUntil(
      async () => (await $$("span=E2E-UI")).length < before,
      { timeout: 8000, timeoutMsg: "connection was not deleted" },
    );
  }
}

describe("YourMiniDB critical path", () => {
  before(async () => {
    seed();
    await deleteAllE2eUi(); // clear leftovers from earlier crashed runs
  });

  it("connects, queries a table, and Ctrl+click drills into the FK target", async () => {
    // --- create the connection through the dialog ---
    await step("open dialog", () =>
      $('//button[text()="+ Connection"]').click(),
    );
    const dialog = await step("wait dialog", async () => {
      const d = await $("div.fixed.inset-0.z-50");
      await d.waitForDisplayed();
      return d;
    });
    const inputs = await step("get inputs", () => dialog.$$("input"));
    // postgres form order: name, host, port, username, database, password
    await step("fill name", () => inputs[0].setValue("E2E-UI"));
    await step("fill host", () => inputs[1].setValue("127.0.0.1"));
    await step("fill port", () => inputs[2].setValue("15432"));
    await step("fill user", () => inputs[3].setValue("testuser"));
    await step("fill db", () => inputs[4].setValue("testdb"));
    await step("fill pw", () => inputs[5].setValue("testpass"));
    await step("save", () => dialog.$("button=Save").click());
    await step("dialog closes", () => dialog.waitForExist({ reverse: true }));

    // --- connect and expand the tree to app.orders ---
    await step("connect", () => $('div[title="Connect"]').click());
    await step("connected", () =>
      $('div[title="Disconnect"]').waitForExist({ timeout: 20000 }),
    );
    await step("expand Databases", () => $("span=Databases").click());
    await step("expand testdb", () => $("span=testdb").click());
    await step("expand app", () => $("span=app").click());
    await step("open orders", () => $("span=orders").click());

    // --- grid must show orders rows ---
    await step("grid header", () =>
      $('div[title*="user_id"]').waitForExist({ timeout: 15000 }),
    );
    const row0 = await step("row0", async () => {
      const r = await $('div[data-index="0"]');
      await r.waitForExist();
      return r;
    });
    const cells = await step("cells", () => row0.$$("div"));
    // children: [0] row number, [1] id, [2] user_id, [3] total
    const fkCell = cells[2];
    const fkValue = await step("fk value", () => fkCell.getAttribute("title"));
    expect(fkValue).toBeTruthy();

    // --- Ctrl+click the FK cell: one atomic actions payload so Control is
    // held down across the pointer press/release (W3C input state) ---
    // Real W3C input: hold Control across the click. Pause padding keeps the
    // key down through pointer move/down/up under both tick-dispatch models;
    // keyDown first, keyUp last, click in between.
    const origin = await step("cell ref", () => ref(fkCell));
    await step("ctrl+click actions", () =>
      browser.performActions([
        {
          type: "key",
          id: "k",
          actions: [
            { type: "keyDown", value: "" }, // Control
            { type: "pause", duration: 150 },
            { type: "pause", duration: 150 },
            { type: "pause", duration: 150 },
            { type: "keyUp", value: "" },
          ],
        },
        {
          type: "pointer",
          id: "p",
          parameters: { pointerType: "mouse" },
          actions: [
            { type: "pause", duration: 100 },
            { type: "pointerMove", duration: 0, origin, x: 8, y: 8 },
            { type: "pointerDown", button: 0 },
            { type: "pointerUp", button: 0 },
          ],
        },
      ]),
    );
    await step("release actions", () => browser.releaseActions());

    // --- referenced table opens as a new active tab, pre-filtered ---
    // scope to the tab strip: the sidebar also lists a "users" table leaf
    await step("users tab", async () => {
      const t = await $(
        '//div[contains(@class, "max-w-56")][.//span[text()="users"]]',
      );
      try {
        await t.waitForExist({ timeout: 10000 });
      } catch (e) {
        // Distinguish failure modes: which column did the inspector open
        // (user_id → guard failed; other → wrong cell), and what cells exist.
        const inspector = await $("span=Cell Inspector").isExisting();
        let inspectedCol = "(none)";
        let cellTitles = [];
        if (inspector) {
          inspectedCol = await $("div.w-96 div.text-emerald-400")
            .getText()
            .catch(() => "(?)");
        } else {
          for (const d of await row0.$$("div")) {
            cellTitles.push(await d.getAttribute("title"));
          }
        }
        const status = await browser.$("body").getText();
        const fkLine = status.split("\n").find((l) => l.includes("fk:")) ?? "(none)";
        console.log(
          `DIAG inspectorOpen=${inspector} inspectorCol=${JSON.stringify(inspectedCol)} cellTitles=${JSON.stringify(cellTitles)} fkValue=${JSON.stringify(fkValue)} statusFk=${JSON.stringify(fkLine)}`,
        );
        throw e;
      }
    });
    await step("fk badge", () =>
      browser.waitUntil(
        async () =>
          (await browser.$("body").getText()).includes(`fk: id = ${fkValue}`),
        { timeout: 15000, timeoutMsg: "FK filter badge never appeared" },
      ),
    );
    await step("filtered rows", () =>
      browser.waitUntil(
        async () =>
          (await browser.$("body").getText()).includes("1 row · page size 200"),
        { timeout: 15000, timeoutMsg: "filtered users grid never showed 1 row" },
      ),
    );
  });

  after(async () => {
    // Best-effort: remove E2E-UI connections (config + keyring) so runs don't
    // accumulate entries in the real app config.
    try {
      await deleteAllE2eUi();
      console.log("<< cleanup: E2E-UI connections deleted");
    } catch (e) {
      console.warn("cleanup skipped:", e.message);
    }
  });
});
