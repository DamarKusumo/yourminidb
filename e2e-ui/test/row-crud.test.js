import { execFileSync } from "node:child_process";

/**
 * Row CRUD happy path through the real UI: inline edit → staged → Save SQL
 * preview → apply; staged edits survive refresh and tab switch; insert and
 * delete rows. Requires the e2e PG container (ymd-e2e-pg, port 15432).
 *
 * Self-contained (own seed + connection setup) so it runs independently of
 * critical-path.test.js order.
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
DROP TABLE IF EXISTS app.orders;
CREATE TABLE app.orders (
  id SERIAL PRIMARY KEY,
  user_id INT NOT NULL REFERENCES app.users(id),
  total NUMERIC
);
DELETE FROM app.orders;
DELETE FROM app.users;
-- SERIAL sequences keep counting across runs; restart so seeded ids are
-- deterministic (test inserts reference user id 1).
ALTER SEQUENCE app.users_id_seq RESTART WITH 1;
ALTER SEQUENCE app.orders_id_seq RESTART WITH 1;
INSERT INTO app.users (email, active, score) VALUES
  ('a@x.com', true, 9.1), ('b@x.com', false, 5.0), ('c@x.com', true, 7.7);
INSERT INTO app.orders (user_id, total)
SELECT u.id, v.total FROM app.users u
JOIN (VALUES ('a@x.com', 10.5), ('b@x.com', 20.0), ('a@x.com', 30.25)) AS v(email, total)
  ON v.email = u.email;
CREATE OR REPLACE VIEW app.active_users AS
  SELECT id, email FROM app.users WHERE active;
`;

function seed() {
  execFileSync(
    "docker",
    ["exec", "ymd-e2e-pg", "psql", "-h", "127.0.0.1", "-p", "15432",
     "-U", "testuser", "-d", "testdb", "-c", SEED_SQL],
    { stdio: "pipe" },
  );
}

async function step(name, fn) {
  console.log(`>> ${name}`);
  const out = await fn();
  console.log(`<< ${name}`);
  return out;
}

async function ref(el) {
  const id = await el.elementId;
  if (!id) throw new Error("element has no elementId");
  return { "element-6066-11e4-a52e-4f735466cecf": id };
}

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
    await browser.waitUntil(
      async () => (await $$("span=E2E-UI")).length < before,
      { timeout: 8000, timeoutMsg: "connection was not deleted" },
    );
  }
}

/** Body text (status bar / banners live there). */
async function bodyText() {
  return browser.$("body").getText();
}

async function waitBodyIncludes(needle, timeoutMsg) {
  await browser.waitUntil(
    async () => (await bodyText()).includes(needle),
    { timeout: 15000, timeoutMsg: timeoutMsg ?? `body never contained: ${needle}` },
  );
}

/** Double-click a cell in the given row, fill the editor, commit with Enter. */
async function editCell(row, cellIdx, value) {
  const cells = await row.$$("div");
  await cells[cellIdx].doubleClick();
  await browser.waitUntil(
    async () =>
      browser.execute(
        () => !!document.querySelector('div[data-index="0"] input'),
      ),
    { timeout: 5000, timeoutMsg: "editor never opened" },
  );
  // Fill + commit in ONE in-page task: wdio element handles go stale on this
  // editor node (blur ~800ms after open kills setValue retries).
  const filled = await browser.execute((val) => {
    const input = document.querySelector('div[data-index="0"] input');
    if (!input) return false;
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    ).set;
    setter.call(input, val);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    return true;
  }, value);
  if (!filled) throw new Error("in-page fill failed");
  await browser.waitUntil(
    async () =>
      browser.execute(
        () => !document.querySelector('div[data-index="0"] input'),
      ),
    { timeout: 5000, timeoutMsg: "editor did not close after Enter" },
  );
}

/** Find the grid row (absolute-positioned) whose cell text matches. */
async function rowContaining(text) {
  const row = $(
    `//div[contains(@class, "absolute")][.//span[text()="${text}"]]`,
  );
  await row.waitForExist({ timeout: 10000 });
  return row;
}

describe("YourMiniDB row CRUD", () => {
  before(async () => {
    seed();
    await deleteAllE2eUi();

    await step("open dialog", () =>
      $('//button[text()="+ Connection"]').click(),
    );
    const dialog = await step("wait dialog", async () => {
      const d = await $("div.fixed.inset-0.z-50");
      await d.waitForDisplayed();
      return d;
    });
    const inputs = await step("get inputs", () => dialog.$$("input"));
    await step("fill name", () => inputs[0].setValue("E2E-UI"));
    await step("fill host", () => inputs[1].setValue("127.0.0.1"));
    await step("fill port", () => inputs[2].setValue("15432"));
    await step("fill user", () => inputs[3].setValue("testuser"));
    await step("fill db", () => inputs[4].setValue("testdb"));
    await step("fill pw", () => inputs[5].setValue("testpass"));
    await step("save", () => dialog.$("button=Save").click());
    await step("dialog closes", () => dialog.waitForExist({ reverse: true }));

    await step("connect", () => $('div[title="Connect"]').click());
    await step("connected", () =>
      $('div[title="Disconnect"]').waitForExist({ timeout: 20000 }),
    );
    await step("expand Databases", () => $("span=Databases").click());
    await step("expand testdb", () => $("span=testdb").click());
    await step("expand app", () => $("span=app").click());
    await step("open orders", () => $("span=orders").click());
    await step("grid header", () =>
      $('div[title*="user_id"]').waitForExist({ timeout: 15000 }),
    );
  });

  it("edits a cell, previews SQL, and persists on Save", async () => {
    const row0 = await step("row0", () => $("div[data-index=\"0\"]"));
    await step("edit total", () => editCell(row0, 3, "99.99"));

    await step("staged marker", async () => {
      await waitBodyIncludes("1 unsaved change");
      const cells = await row0.$$("div");
      const cls = await cells[3].getAttribute("class");
      if (!cls.includes("bg-amber-900")) {
        throw new Error(`edited cell not marked dirty: ${cls}`);
      }
    });

    await step("open save preview", async () => {
      await $("button=Save…").click();
      const modal = await $("div.fixed.inset-0.z-40");
      await modal.waitForDisplayed({ timeout: 10000 });
      const sql = await modal.$("pre").getText();
      if (!/UPDATE .*orders.* SET .*total.* = 99\.99.* WHERE .*id/.test(sql)) {
        throw new Error(`unexpected preview SQL: ${sql}`);
      }
    });

    await step("confirm apply", async () => {
      await $("button=Confirm & Run").click();
      const modal = await $("div.fixed.inset-0.z-40");
      await modal.waitForExist({ reverse: true, timeout: 20000 });
    });

    await step("persisted after refresh", async () => {
      await $('button[title="Refresh"]').click();
      // Row order is not guaranteed (no ORDER BY) — search by content.
      await browser.waitUntil(
        async () =>
          $(
            '//div[contains(@class, "absolute")][.//div[@title="99.99"]]',
          ).isExisting(),
        { timeout: 15000, timeoutMsg: "edited value never persisted" },
      );
    });
  });

  it("keeps staged edits across refresh and tab switch; Undo clears", async () => {
    const row0 = await step("row0", () => $("div[data-index=\"0\"]"));
    await step("edit total", () => editCell(row0, 3, "77.77"));
    await waitBodyIncludes("1 unsaved change");

    await step("refresh keeps staging", async () => {
      await $('button[title="Refresh"]').click();
      await waitBodyIncludes("1 unsaved change");
      const cells = await row0.$$("div");
      const cls = await cells[3].getAttribute("class");
      if (!cls.includes("bg-amber-900")) {
        throw new Error(`staging lost on refresh: ${cls}`);
      }
    });

    await step("tab switch keeps staging", async () => {
      await $("span=users").click(); // opens users tab
      const usersTab = await $(
        '//div[contains(@class, "max-w-56")][.//span[text()="users"]]',
      );
      await usersTab.waitForExist({ timeout: 10000 });
      await $(
        '//div[contains(@class, "max-w-56")][.//span[text()="orders"]]',
      ).click(); // back to orders — still mounted, edits intact
      await waitBodyIncludes("1 unsaved change");
      const cells = await row0.$$("div");
      const cls = await cells[3].getAttribute("class");
      if (!cls.includes("bg-amber-900")) {
        throw new Error(`staging lost on tab switch: ${cls}`);
      }
    });

    await step("undo clears", async () => {
      await $("button=Undo").click();
      await browser.waitUntil(
        async () => !(await bodyText()).includes("unsaved change"),
        { timeout: 10000, timeoutMsg: "Undo did not clear staged edits" },
      );
      const saveBtn = await $("button=Save…");
      if (await saveBtn.isEnabled()) throw new Error("Save still enabled after Undo");
      const cells = await row0.$$("div");
      const cls = await cells[3].getAttribute("class");
      if (cls.includes("bg-amber-900")) throw new Error("dirty marker survived Undo");
    });
  });

  it("inserts a new row via + Row and Save", async () => {
    await step("add row", async () => {
      await $("button=＋ Row").click();
      // insert row is staged at the top and editing the first column
      const input = await $('div[data-index="0"] input');
      await input.waitForExist({ timeout: 5000 });
      await browser.keys("Escape"); // id is SERIAL — leave it to the DB default
      await input.waitForExist({ reverse: true, timeout: 5000 });
      await waitBodyIncludes("1 unsaved change");
    });

    await step("fill user_id and total", async () => {
      const row0 = await $("div[data-index=\"0\"]");
      const cls = await row0.getAttribute("class");
      if (!cls.includes("bg-emerald-900")) {
        throw new Error(`top row is not the pending insert: ${cls}`);
      }
      await editCell(row0, 2, "1"); // user_id
      await editCell(row0, 3, "55.5"); // total
      await waitBodyIncludes("1 unsaved change");
    });

    await step("preview insert", async () => {
      await $("button=Save…").click();
      const modal = await $("div.fixed.inset-0.z-40");
      await modal.waitForDisplayed({ timeout: 10000 });
      const sql = await modal.$("pre").getText();
      if (!/INSERT INTO .*orders/.test(sql) || !sql.includes("55.5")) {
        throw new Error(`unexpected insert SQL: ${sql}`);
      }
      await $("button=Confirm & Run").click();
      await modal.waitForExist({ reverse: true, timeout: 20000 });
    });

    await step("inserted row visible", async () => {
      await $('button[title="Refresh"]').click();
      await rowContaining("55.5");
    });
  });

  it("deletes the staged row and it disappears after Save", async () => {
    const target = await step("find inserted row", () => rowContaining("55.5"));

    await step("select + delete", async () => {
      const gutter = await target.$("div"); // first child = row number
      await gutter.click();
      await $("button=🗑").click(); // native confirm auto-accepted
      await waitBodyIncludes("1 unsaved change");
      const cls = await target.getAttribute("class");
      if (!cls.includes("line-through")) {
        throw new Error(`delete not staged (no line-through): ${cls}`);
      }
    });

    await step("preview delete", async () => {
      await $("button=Save…").click();
      const modal = await $("div.fixed.inset-0.z-40");
      await modal.waitForDisplayed({ timeout: 10000 });
      const sql = await modal.$("pre").getText();
      if (!/DELETE FROM .*orders.* WHERE .*id/.test(sql)) {
        throw new Error(`unexpected delete SQL: ${sql}`);
      }
      await $("button=Confirm & Run").click();
      await modal.waitForExist({ reverse: true, timeout: 20000 });
    });

    await step("row gone", async () => {
      await $('button[title="Refresh"]').click();
      const rows = await $$('div[data-index]');
      for (const r of rows) {
        const cls = await r.getAttribute("class");
        if (cls.includes("line-through")) {
          throw new Error("strikethrough row still present after save");
        }
      }
      const stillThere = await $(
        '//div[contains(@class, "absolute")][.//span[text()="55.5"]]',
      ).isExisting();
      if (stillThere) throw new Error("deleted row still visible after refresh");
    });
  });

  it("opens a view from the sidebar read-only", async () => {
    // The sidebar tree lists views; the tab must carry kind so the gate applies.
    await step("open view", async () => {
      await $("span=active_users").click();
      await browser.waitUntil(
        async () => (await bodyText()).includes("Views are read-only"),
        { timeout: 15000, timeoutMsg: "view gate message never appeared" },
      );
    });

    await step("affordances disabled", async () => {
      // Hidden keep-mounted tabs still hold enabled buttons in the DOM —
      // scope to buttons NOT inside a .hidden ancestor (the active panel).
      const visible = (label) =>
        $(
          `//button[not(ancestor::div[contains(@class, "hidden")])][text()="${label}"]`,
        );
      if (await visible("Save…").isEnabled()) {
        throw new Error("Save enabled on a view");
      }
      if (await visible("＋ Row").isEnabled()) {
        throw new Error("+ Row enabled on a view");
      }
    });

    await step("cells not editable", async () => {
      const row0 = await $("div[data-index=\"0\"]");
      const cells = await row0.$$("div");
      await cells[1].doubleClick(); // first data column
      await browser.pause(400);
      const editable = await browser.execute(
        () => !!document.querySelector('div[data-index="0"] input'),
      );
      if (editable) throw new Error("editor opened on a view cell");
    });
  });

  after(async () => {
    try {
      await deleteAllE2eUi();
      console.log("<< cleanup: E2E-UI connections deleted");
    } catch (e) {
      console.warn("cleanup skipped:", e.message);
    }
  });
});
