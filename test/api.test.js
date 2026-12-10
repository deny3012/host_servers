"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const apiSource = fs.readFileSync(require.resolve("../public/api.js"), "utf8");

function createApi(fetchImplementation, onUnauthorized = () => {}) {
  const context = { window: {}, fetch: fetchImplementation };
  vm.runInNewContext(apiSource, context, { filename: "public/api.js" });
  return context.window.createPanelApi(onUnauthorized);
}

test("JSON requests preserve caller headers and return the parsed response", async () => {
  const expectedBody = { servers: [] };
  let requestOptions;
  const api = createApi(async (url, options) => {
    requestOptions = { url, options };
    return { status: 200, ok: true, json: async () => expectedBody };
  });

  const result = await api.request("/api/servers", {
    method: "POST",
    headers: { "X-Request-ID": "req-1" },
    body: "{}"
  });

  assert.equal(requestOptions.url, "/api/servers");
  assert.equal(requestOptions.options.headers["Content-Type"], "application/json");
  assert.equal(requestOptions.options.headers["X-Request-ID"], "req-1");
  assert.equal(result, expectedBody);
});

test("unauthorized responses invoke the session handler and surface the API error", async () => {
  let unauthorizedCalls = 0;
  const api = createApi(async () => ({
    status: 401,
    ok: false,
    json: async () => ({ error: "Sesión caducada." })
  }), () => { unauthorizedCalls += 1; });

  await assert.rejects(api.request("/api/servers"), (error) => error.message === "Sesión caducada.");
  assert.equal(unauthorizedCalls, 1);
});

test("file uploads retain their content type and body", async () => {
  const file = Buffer.from("archive");
  let requestOptions;
  const api = createApi(async (url, options) => {
    requestOptions = { url, options };
    return { status: 200, ok: true, json: async () => ({ uploaded: true }) };
  });

  const result = await api.uploadRequest("/api/upload", file, "application/zip");

  assert.equal(requestOptions.url, "/api/upload");
  assert.equal(requestOptions.options.method, "POST");
  assert.equal(requestOptions.options.headers["Content-Type"], "application/zip");
  assert.equal(requestOptions.options.body, file);
  assert.deepEqual(result, { uploaded: true });
});
