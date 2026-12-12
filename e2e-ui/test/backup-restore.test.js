import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Backup & Restore through the real UI: point Settings at the .e2e-bin docker
 * shims, open Backup… from the connection context menu, type paths directly
 * into the modal inputs (the native Browse dialogs are not drivable), run the
 * job to completion, then drop app.orders and restore it back.
 * Requires ymd-e2e-pg on 15432 and .e2e-bin wrappers (memory fixtures).
 *
 * Self-contained (own seed + connection + settings) so it runs independently
 * of the other specs' order.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");
const PG_DUMP = path.join(REPO, ".e2e-bin", "pg_dump.cmd");
const PG_RESTORE = path.join(REPO, ".e2e-bin", "pg_restore.cmd");
// pg_dump runs INSIDE the container (wrapper = docker exec), so the path must
// be the container-side mount; the host file lands at DUMP_HOST via the volume.
const DUMP_CONTAINER = "/e2e/ui_backup.dump";
const DUMP_HOST = path.join(REPO, ".e2e-out", "ui_backup.dump");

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
CREATE OR REPLACE VIEW app.active_users AS
  SELECT id, email FROM app.users WHERE active;
`;

function psql(sql) {
  return execFileSync(
    "docker",
    ["exec", "ymd-e2e-pg", "psql", "-h", "127.0.0.1", "-p", "15432",
     "-U", "testuser", "-d", "testdb", "-tA", "-c", sql],
    { stdio: "pipe" },
  )
    .toString()
    .trim();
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

async function rightClick(el) {
  const origin = await ref(el);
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
}

async function deleteAllE2eUi() {
  for (let i = 0; i < 6; i++) {
    const names = await $$("span=E2E-UI");
    if (names.length === 0) return;
    const before = names.length;
    await rightClick(names[0]);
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

/** Open Settings, set (or clear) the CLI binary paths, save, close. */
async function setCliTools(pgDump, pgRestore) {
  await $("button=Settings").click();
  const modal = await $("div.fixed.inset-0.z-50");
  await modal.waitForDisplayed({ timeout: 10000 });
  const first = await modal.$("input");
  await first.waitForExist({ timeout: 10000 }); // "Loading…" until getSettings returns
  const inputs = await modal.$$("input");
  await inputs[0].setValue(pgDump);
  await inputs[1].setValue(pgRestore);
  const save = await modal.$("button=Save");
  await save.click();
  await browser.waitUntil(
    async () => (await save.getText()).includes("Saved"),
    { timeout: 5000, timeoutMsg: "settings never saved" },
  );
  await modal.$("button=Close").click();
  await modal.waitForExist({ reverse: true, timeout: 5000 });
}

/** Right-click the E2E-UI connection → Backup… */
async function openBackupModal() {
  const name = await $("span=E2E-UI");
  await rightClick(name);
  await $("button=Backup…").click();
  const modal = await $("div.fixed.inset-0.z-50");
  await modal.waitForDisplayed({ timeout: 10000 });
  const h2 = await modal.$("h2").getText();
  if (!h2.includes("Backup & Restore")) {
    throw new Error(`wrong modal opened: ${h2}`);
  }
  return modal;
}

/** Tick a checklist/objects checkbox (by label XPath) if not already ticked. */
async function checkLabel(xpath) {
  const label = await $(xpath);
  await label.waitForExist({ timeout: 10000 });
  const cb = await label.$("input");
  if (!(await cb.isSelected())) await label.click();
}

/**
 * Start the job from the preview tab and wait for a settled result.
 * The stale ✓ from a previous run is cleared by start() — wait for that
 * first so the completion wait can't pass on the old marker.
 */
async function runJob(startXpath, timeoutMsg) {
  await $(startXpath).click();
  await browser.waitUntil(
    async () => !(await bodyText()).includes("✓ completed"),
    { timeout: 5000, timeoutMsg: "stale completion marker never cleared" },
  );
  await browser.waitUntil(
    async () => {
      const t = await bodyText();
      return t.includes("✓ completed") || t.includes("✗ exit");
    },
    { timeout: 60000, timeoutMsg },
  );
  const t = await bodyText();
  if (!t.includes("✓ completed")) {
    throw new Error(`${timeoutMsg} — body tail: ${t.slice(-800)}`);
  }
}

describe("YourMiniDB backup & restore", () => {
  before(async () => {
    if (!fs.existsSync(PG_DUMP) || !fs.existsSync(PG_RESTORE)) {
      throw new Error(".e2e-bin wrappers missing — see e2e-pg-container-fixture memory");
    }
    psql(SEED_SQL);
    if (psql("SELECT count(*) FROM app.orders") !== "3") {
      throw new Error("seed failed: app.orders count != 3");
    }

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

    await step("configure CLI shims", () => setCliTools(PG_DUMP, PG_RESTORE));
  });

  it("dumps schema app through the modal to the shared volume", async () => {
    fs.rmSync(DUMP_HOST, { force: true });

    const modal = await step("open backup modal", openBackupModal);

    await step("password", () =>
      modal.$('input[type="password"]').setValue("testpass"),
    );
    // Typed directly: the Browse… button opens a native dialog tauri-driver
    // cannot drive.
    await step("output path", () =>
      modal.$('input[placeholder="/path/to/file"]').setValue(DUMP_CONTAINER),
    );
    await step("scope to schema app", () =>
      checkLabel('//label[.//span[text()="app"]]'),
    );

    await step("preview shows pg_dump -n app", async () => {
      await $('//button[contains(text(), "Command Preview")]').click();
      await browser.waitUntil(
        async () => {
          const t = await modal.$("pre").getText();
          return t.includes("pg_dump") && t.includes("-n app");
        },
        { timeout: 10000, timeoutMsg: "preview never showed pg_dump -n app" },
      );
    });

    await step("run backup", () =>
      runJob('//button[text()="Start Backup"]', "backup never settled"),
    );

    await step("dump on host volume", async () => {
      if (!fs.existsSync(DUMP_HOST) || fs.statSync(DUMP_HOST).size < 100) {
        throw new Error(`dump missing or empty at ${DUMP_HOST}`);
      }
    });
  });

  it("restores app.orders after dropping it", async () => {
    await step("drop app.orders", async () => {
      psql("DROP TABLE IF EXISTS app.orders CASCADE");
      if (psql("SELECT to_regclass('app.orders')") !== "") {
        throw new Error("app.orders still present after DROP");
      }
    });

    const modal = await step("modal still open", openBackupModalState);

    await step("switch to Restore", () =>
      $('//button[text()="Restore"]').click(),
    );
    await step("general tab", () =>
      $('//button[text()="General"]').click(),
    );
    await step("input path", () =>
      modal.$('input[placeholder="/path/to/file"]').setValue(DUMP_CONTAINER),
    );
    // password + schema checklist persist across the mode switch; assert them.
    await step("schema still checked", async () => {
      const label = await $('//label[.//span[text()="app"]]');
      const cb = await label.$("input");
      if (!(await cb.isSelected())) throw new Error("schema app unchecked");
    });

    await step("objects tab", () =>
      $('//button[contains(text(), "Objects")]').click(),
    );
    await step("check --clean", () =>
      checkLabel('//label[contains(., "--clean")]'),
    );
    await step("check --if-exists", () =>
      checkLabel('//label[contains(., "--if-exists")]'),
    );

    await step("preview shows pg_restore", async () => {
      await $('//button[contains(text(), "Command Preview")]').click();
      await browser.waitUntil(
        async () => {
          const t = await modal.$("pre").getText();
          return t.includes("pg_restore") && t.includes("--clean");
        },
        { timeout: 10000, timeoutMsg: "preview never showed pg_restore --clean" },
      );
    });

    await step("run restore", () =>
      runJob('//button[text()="Start Restore"]', "restore never settled"),
    );

    await step("table and rows back", async () => {
      if (psql("SELECT to_regclass('app.orders')") !== "app.orders") {
        throw new Error("app.orders missing after restore");
      }
      const orders = psql("SELECT count(*) FROM app.orders");
      const users = psql("SELECT count(*) FROM app.users");
      if (orders !== "3" || users !== "3") {
        throw new Error(`row counts wrong after restore: orders=${orders} users=${users}`);
      }
    });

    await step("close modal", async () => {
      const close = await $('//div[contains(@class, "z-50")]//button[text()="×"]');
      await close.click();
      await close.waitForExist({ reverse: true, timeout: 5000 });
    });
  });

  after(async () => {
    try {
      const close = await $('//div[contains(@class, "z-50")]//button[text()="×"]');
      if (await close.isExisting()) await close.click();
    } catch {
      // modal already closed
    }
    // Leave the user's real config as we found it — .e2e-bin shims would
    // silently docker-exec real backups.
    try {
      await setCliTools("", "");
      console.log("<< cleanup: CLI settings reset");
    } catch (e) {
      console.warn("settings reset skipped:", e.message);
    }
    try {
      await deleteAllE2eUi();
      console.log("<< cleanup: E2E-UI connections deleted");
    } catch (e) {
      console.warn("cleanup skipped:", e.message);
    }
  });
});

/** The modal persists across its() blocks — re-acquire it without reopening. */
async function openBackupModalState() {
  const modal = await $("div.fixed.inset-0.z-50");
  await modal.waitForDisplayed({ timeout: 5000 });
  const h2 = await modal.$("h2").getText();
  if (!h2.includes("Backup & Restore")) {
    throw new Error(`backup modal not open: ${h2}`);
  }
  return modal;
}
