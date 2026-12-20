import assert from "node:assert/strict";
import test from "node:test";
import worker from "./profile/worker.js";

function setup(t, response = new Response()) {
  const entries = new Map();
  const env = {
    BEARER_SECRET: "local",
    TWITTER_API_KEY: "legacy",
    PROFILE_PROVIDER: "blipbird",
    BLIPBIRD_API_KEY: "new",
    KV: {
      get: (key) => entries.get(key),
      put(key, value, { expirationTtl }) {
        assert.equal(expirationTtl, 86400);
        entries.set(key, value);
      },
    },
  };
  const lookup = (name = "example", token = "local") =>
    worker.fetch(new Request("https://profile.test/" + name, {
      headers: { Authorization: "Bearer " + token },
    }), env);
  const calls = [];
  t.mock.method(globalThis, "fetch", async (...args) => {
    calls.push(args);
    return response.clone();
  });
  return { lookup, env, entries, calls };
}

test("opt-in lookup caches only its own result and keeps the large avatar", async (t) => {
  const data = { id: "42", userName: "Example", profilePicture: "avatar_normal.jpg" };
  const { lookup, env, entries, calls } = setup(t, Response.json({ status: "success", data }));
  entries.set("user:example", '{"id":"1"}');
  const result = await lookup();
  assert.equal(result.headers.get("X-Cache"), "MISS");
  assert.deepEqual(await result.json(), { ...data, profilePicture: "avatar_400x400.jpg" });
  assert.equal((await lookup()).headers.get("X-Cache"), "HIT");
  delete env.PROFILE_PROVIDER;
  assert.deepEqual(await (await lookup()).json(), { id: "1" });
  assert.equal(calls.length, 1);
  const [url, options] = calls[0];
  assert.equal(String(url), "https://api.blipbird.com/twitter/user/info?userName=example");
  assert.deepEqual(options.headers, { "X-API-Key": "new" });
  assert.equal(options.redirect, "error");
});

test("a new key alone cannot switch providers or retry a legacy 410", async (t) => {
  const { lookup, env, entries, calls } = setup(t, new Response(null, { status: 410 }));
  delete env.PROFILE_PROVIDER;
  assert.equal((await lookup()).status, 502);
  assert.equal(calls.length, 1);
  assert.equal(String(calls[0][0]), "https://api.twitterapi.io/twitter/user/info?userName=example");
  assert.equal(calls[0][1].headers["X-API-Key"], "legacy");
  assert.equal(entries.size, 0);
});

test("reject unauthorized or invalid lookups before a paid call", async (t) => {
  const { lookup, env, calls } = setup(t);
  assert.equal((await lookup("example", "wrong")).status, 401);
  assert.equal((await lookup("Example")).status, 302);
  assert.equal((await lookup("bad/name")).status, 400);
  for (const key of [undefined, " ", "legacy"]) {
    env.BLIPBIRD_API_KEY = key;
    assert.equal((await lookup()).status, 500);
  }
  env.PROFILE_PROVIDER = "typo";
  assert.equal((await lookup()).status, 500);
  assert.equal(calls.length, 0);
});

for (const [name, body, status, expected] of [
  ["missing user", { status: "error", msg: "user not found" }, 200, 404],
  ["bad upstream", {}, 503, 502],
  ["mismatched user", { status: "success", data: { id: "42", userName: "other", profilePicture: "" } }, 200, 502],
]) {
  test(name + " never populates KV or triggers a second lookup", async (t) => {
    const { lookup, entries, calls } = setup(t, Response.json(body, { status }));
    assert.equal((await lookup()).status, expected);
    assert.equal(entries.size, 0);
    assert.equal(calls.length, 1);
  });
}
