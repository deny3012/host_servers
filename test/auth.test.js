"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createAuthenticator, createCredentials } = require("../auth");

const BOOTSTRAP_TOKEN = "test-bootstrap-token-with-at-least-32-bytes";

test("validates administrator username and password requirements", async () => {
  await assert.rejects(createCredentials("ab", "correct-horse-battery-staple"), { status: 400 });
  await assert.rejects(createCredentials("admin", "short"), { status: 400 });
  await assert.rejects(createCredentials("admin", "x".repeat(257)), { status: 400 });
  await assert.rejects(createCredentials("bad user", "correct-horse-battery-staple"), { status: 400 });
});

test("requires a bootstrap token before enabling initial registration", () => {
  assert.throws(() => createAuthenticator(), /token de configuración inicial/);
});

test("registers the sole allowed account and persists only its salted password hash", async () => {
  const auth = createAuthenticator(null, BOOTSTRAP_TOKEN);
  let storedUsers = [];
  const persistUsers = async (users) => { storedUsers = users; };
  await assert.rejects(
    auth.register("deny", "correct-horse-battery-staple", "wrong-bootstrap-token", persistUsers, "127.0.0.1"),
    { status: 403 }
  );
  const adminToken = await auth.register(
    "deny",
    "correct-horse-battery-staple",
    BOOTSTRAP_TOKEN,
    persistUsers,
    "127.0.0.1"
  );

  assert.equal(auth.isAuthenticated(adminToken), true);
  assert.equal(storedUsers.length, 1);
  assert.deepEqual(storedUsers.map((user) => user.username), ["deny"]);
  assert.ok(storedUsers.every((user) => user.passwordHash !== "correct-horse-battery-staple"));
  assert.equal(auth.canRegister(), false);
  assert.equal(await auth.login("DENY", "correct-horse-battery-staple", "127.0.0.3").then(Boolean), true);
  await assert.rejects(
    auth.register("other-user", "correct-horse-battery-staple", BOOTSTRAP_TOKEN, persistUsers, "127.0.0.4"),
    { status: 409 }
  );
  await assert.rejects(
    auth.register("deny", "correct-horse-battery-staple", BOOTSTRAP_TOKEN, persistUsers, "127.0.0.5"),
    { status: 409 }
  );
});

test("does not register an account if durable storage fails", async () => {
  const auth = createAuthenticator(null, BOOTSTRAP_TOKEN);
  await assert.rejects(
    auth.register("deny", "correct-horse-battery-staple", BOOTSTRAP_TOKEN, async () => {
      throw new Error("disk unavailable");
    }, "127.0.0.1"),
    /disk unavailable/
  );
  await assert.rejects(
    auth.login("deny", "correct-horse-battery-staple", "127.0.0.1"),
    { status: 401 }
  );
});

test("limits account registration by client address", async () => {
  const auth = createAuthenticator(null, BOOTSTRAP_TOKEN);
  const persistUsers = async () => {};
  for (let index = 0; index < 5; index += 1) {
    await assert.rejects(
      auth.register("other-user", "correct-horse-battery-staple", BOOTSTRAP_TOKEN, persistUsers, "192.0.2.1"),
      { status: 403 }
    );
  }
  await assert.rejects(
    auth.register("other-user", "correct-horse-battery-staple", BOOTSTRAP_TOKEN, persistUsers, "192.0.2.1"),
    { status: 429 }
  );
  assert.equal(
    await auth.register("deny", "correct-horse-battery-staple", BOOTSTRAP_TOKEN, persistUsers, "192.0.2.2").then(Boolean),
    true
  );
});

test("creates, reads, and revokes an authenticated session", async () => {
  const credentials = await createCredentials("Admin.User", "correct-horse-battery-staple");
  const auth = createAuthenticator([credentials]);
  const token = await auth.login("admin.user", "correct-horse-battery-staple", "127.0.0.1");

  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(auth.isAuthenticated(token), true);
  assert.equal(auth.readToken(`other=value; bloque_session=${token}`), token);
  assert.equal(auth.readToken(`bloque_session=${token}; bloque_session=${token}`), null);

  auth.logout(token);
  assert.equal(auth.isAuthenticated(token), false);
});

test("limits repeated failed username and password attempts by client address", async () => {
  const credentials = await createCredentials("administrator", "correct-horse-battery-staple");
  const auth = createAuthenticator([credentials]);

  for (let attempt = 0; attempt < 5; attempt += 1) {
    await assert.rejects(auth.login("administrator", "wrong-password", "192.0.2.1"), { status: 401 });
  }
  await assert.rejects(
    auth.login("administrator", "correct-horse-battery-staple", "192.0.2.1"),
    { status: 429 }
  );
  assert.equal(
    await auth.login("administrator", "correct-horse-battery-staple", "192.0.2.2").then(Boolean),
    true
  );
});
