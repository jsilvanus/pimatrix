import assert from "node:assert/strict";
import test from "node:test";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { decide, readAccessKeys, readEnforceMode, routeLevel, levelFromAuthorization } from "../src/access.js";

const KEYS = {
  PIMATRIX_KEY_VIEW: "key-view",
  PIMATRIX_KEY_CONTENT_CREATION: "key-content",
  PIMATRIX_KEY_OPERATE: "key-operate",
  PIMATRIX_KEY_SETUP: "key-setup",
  PIMATRIX_KEY_ADMIN: "key-admin",
};

function appFor(mode: "off" | "log" | "on") {
  const config = { ...loadConfig({ PIMATRIX_MODE: "simulation", ...KEYS }), access: { mode, keys: readAccessKeys(KEYS, "PIMATRIX") }, authAllowedHosts: [] as string[] };
  return buildApp(config);
}

const bearer = (key: string) => ({ authorization: `Bearer ${key}` });

test("pimatrix access: flag, keys, classes", () => {
  assert.equal(readEnforceMode({}, "PIMATRIX"), "off");
  const keys = readAccessKeys(KEYS, "PIMATRIX");
  assert.equal(levelFromAuthorization("Bearer key-operate", keys), "operate");
  assert.equal(routeLevel("PUT", "/api/v1/outputs/:outputId/source"), "operate");
  assert.equal(routeLevel("DELETE", "/api/v1/quick-options/:id"), "setup");
  assert.equal(decide("PUT", "/api/v1/outputs/:outputId/source", "Bearer key-content", keys).status, 403);
});

test("pimatrix access off and log: writes keep their old behaviour", async (t) => {
  const off = appFor("off");
  t.after(() => off.close());
  assert.notEqual((await off.inject({ method: "PUT", url: "/api/v1/outputs/out1/source", payload: {} })).statusCode, 401);
  const log = appFor("log");
  t.after(() => log.close());
  assert.notEqual((await log.inject({ method: "PUT", url: "/api/v1/outputs/out1/source", payload: {} })).statusCode, 401);
});

test("pimatrix access on: levels enforced; health and verify open", async (t) => {
  const app = appFor("on");
  t.after(() => app.close());
  assert.equal((await app.inject({ method: "GET", url: "/health" })).statusCode, 200);
  assert.equal((await app.inject({ method: "GET", url: "/api/v1/status" })).statusCode, 401);
  assert.equal((await app.inject({ method: "GET", url: "/api/v1/status", headers: bearer("key-view") })).statusCode, 200);
  assert.equal((await app.inject({ method: "PUT", url: "/api/v1/outputs/out1/source", payload: {} })).statusCode, 401);
  assert.equal((await app.inject({ method: "PUT", url: "/api/v1/outputs/out1/source", headers: bearer("key-content"), payload: {} })).statusCode, 403);
  assert.equal((await app.inject({ method: "DELETE", url: "/api/v1/quick-options/x", headers: bearer("key-operate") })).statusCode, 403);
  const ok = await app.inject({ method: "PUT", url: "/api/v1/outputs/out1/source", headers: bearer("key-operate"), payload: {} });
  assert.notEqual(ok.statusCode, 401);
  assert.notEqual(ok.statusCode, 403);
});
