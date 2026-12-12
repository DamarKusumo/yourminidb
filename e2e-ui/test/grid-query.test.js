import { execFileSync } from "node:child_process";

/**
 * Grid query features through the real UI: WHERE filter (apply + clear),
 * column sort cycling (none → asc → desc → none), and pagination (page-size
 * preset via the free-form input, Next/Prev, has-more probe, disabled ends).
 * Requires the e2e PG container (ymd-e2e-pg, port 15432).
 *
 * Self-contained (own seed + connection setup) so it runs independently of
 * the other specs' order.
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
ALTER SEQUENCE app.users_id_seq RESTART WITH 1;
ALTER SEQUENCE app.orders_id_seq RESTART WITH 1;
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

async function bodyText() {
  return browser.$("body").getText();
}

async function waitBodyIncludes(needle, timeoutMsg) {
  await browser.waitUntil(
    async () => (await bodyText()).includes(needle),
    { timeout: 15000, timeoutMsg: timeoutMsg ?? `body never contained: ${needle}` },
  );
}

/** Rows of the active (non-hidden) table panel. */
function visibleRows() {
  return $$('//div[@data-index][not(ancestor::div[contains(@class,"hidden")])]');
}

async function waitVisibleRows(n, timeoutMsg) {
  await browser.waitUntil(
    async () => (await visibleRows()).length === n,
    { timeout: 10000, timeoutMsg: timeoutMsg ?? `expected ${n} visible rows` },
  );
}

/** total column header of the active panel. */
function totalHeader() {
  return $(
    '//div[starts-with(@title, "total ")][not(ancestor::div[contains(@class,"hidden")])]',
  );
}

/** True when data-index-0 row carries the given cell title. */
async function firstRowHasCell(title) {
  return $(`//div[@data-index="0"][not(ancestor::div[contains(@class,"hidden")])][.//div[@title="${title}"]]`).isExisting();
}

describe("YourMiniDB grid query", () => {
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
    await step("seed rows visible", () => waitVisibleRows(3));
  });

  it("applies a WHERE filter and clears it", async () => {
    await step("type filter", () =>
      $('input[placeholder*="status"]').setValue("total > 15"),
    );
    await step("apply", () => $('//button[text()="Apply"]').click());
    await step("filtered to 2 rows", async () => {
      await waitVisibleRows(2, "filter never narrowed to 2 rows");
      await waitBodyIncludes("filter: total > 15");
      // 10.5 is excluded by total > 15
      const excluded = await $(
        '//div[@data-index][not(ancestor::div[contains(@class,"hidden")])][.//div[@title="10.5"]]',
      ).isExisting();
      if (excluded) throw new Error("row 10.5 still visible under filter");
    });

    await step("clear filter", async () => {
      await $('button[title="Clear filter"]').click();
      await waitVisibleRows(3, "clear filter never restored 3 rows");
      await browser.waitUntil(
        async () => !(await bodyText()).includes("filter: total > 15"),
        { timeout: 5000, timeoutMsg: "filter label never cleared" },
      );
    });
  });

  it("cycles column sort none → asc → desc → none", async () => {
    await step("sort asc", async () => {
      await totalHeader().click();
      await browser.waitUntil(
        async () => {
          const h = await totalHeader();
          return (await h.$(".//span[text()=\"↑\"]")).isExisting();
        },
        { timeout: 10000, timeoutMsg: "asc indicator never appeared" },
      );
      await browser.waitUntil(
        () => firstRowHasCell("10.5"),
        { timeout: 10000, timeoutMsg: "asc order: 10.5 not first" },
      );
    });

    await step("sort desc", async () => {
      await totalHeader().click();
      await browser.waitUntil(
        async () => {
          const h = await totalHeader();
          return (await h.$(".//span[text()=\"↓\"]")).isExisting();
        },
        { timeout: 10000, timeoutMsg: "desc indicator never appeared" },
      );
      await browser.waitUntil(
        () => firstRowHasCell("30.25"),
        { timeout: 10000, timeoutMsg: "desc order: 30.25 not first" },
      );
    });

    await step("sort cleared", async () => {
      await totalHeader().click();
      await browser.waitUntil(
        async () => {
          const h = await totalHeader();
          const asc = await h.$(".//span[text()=\"↑\"]").isExisting();
          const desc = await h.$(".//span[text()=\"↓\"]").isExisting();
          return !asc && !desc;
        },
        { timeout: 10000, timeoutMsg: "sort indicator never cleared" },
      );
    });
  });

  it("paginates with a page size of 2", async () => {
    await step("set page size 2", async () => {
      const input = await $('input[title*="Page size"]');
      await input.setValue("2");
      await browser.keys("Enter");
      // "page size 2" alone matches "page size 200" — require a non-digit after.
      await browser.waitUntil(
        async () => /page size 2(?!\d)/.test(await bodyText()),
        { timeout: 10000, timeoutMsg: "page size never applied" },
      );
      await waitBodyIncludes("more pages available", "has-more probe never showed");
      await waitVisibleRows(2);
    });

    await step("p1: Prev disabled, Next enabled", async () => {
      if (await $('//button[text()="← Prev"]').isEnabled()) {
        throw new Error("Prev enabled on page 1");
      }
      if (!(await $('//button[text()="Next →"]').isEnabled())) {
        throw new Error("Next disabled on page 1 with more pages");
      }
    });

    await step("Next → p2 shows the last row as #3", async () => {
      await $('//button[text()="Next →"]').click();
      // React renders p{page} as two text nodes — match on the span's string.
      await browser.waitUntil(
        async () => (await $$('//span[contains(., "p2")]')).length > 0,
        { timeout: 10000, timeoutMsg: "never advanced to p2" },
      );
      await waitVisibleRows(1, "p2 should hold the remaining row");
      const rows = await visibleRows();
      const gutter = await rows[0].$("div"); // first child = row number
      const num = await gutter.getText();
      if (num.trim() !== "3") {
        throw new Error(`row gutter on p2 expected 3, got ${num}`);
      }
      if (await $('//button[text()="Next →"]').isEnabled()) {
        throw new Error("Next still enabled on the last page");
      }
    });

    await step("Prev → back to p1", async () => {
      await $('//button[text()="← Prev"]').click();
      await browser.waitUntil(
        async () => (await $$('//span[contains(., "p1")]')).length > 0,
        { timeout: 10000, timeoutMsg: "never returned to p1" },
      );
      await waitVisibleRows(2);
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
