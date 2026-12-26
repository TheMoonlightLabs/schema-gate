import test from "node:test";
import assert from "node:assert/strict";
import { handleRequest } from "../worker/index.mjs";

const OLD_SCHEMA = { type: "object", properties: { id: { type: "string" } }, required: ["id"] };
const NEW_SCHEMA = { type: "object", properties: { id: { type: "string" }, name: { type: "string" } }, required: ["id"] };

test("GET /.well-known/x402 returns x402 v2 discovery manifest", async () => {
  const res = await handleRequest(new Request("https://sg.example/.well-known/x402"));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.x402Version, 2);
  assert.equal(body.service, "schema-gate");
  assert.equal(body.resources[0].route, "POST /batch");
});

test("POST /diff remains 100% free without auth", async () => {
  const res = await handleRequest(
    new Request("https://sg.example/diff", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ old: OLD_SCHEMA, new: NEW_SCHEMA }),
    })
  );
  assert.equal(res.status, 200);
  assert.equal((await res.json()).ok, true);
});

test("POST /batch returns 402 + PAYMENT-REQUIRED when unpaid and 200 with valid API key", async () => {
  const unpaid = await handleRequest(
    new Request("https://sg.example/batch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ diffs: [{ id: "d1", old: OLD_SCHEMA, new: NEW_SCHEMA }] }),
    })
  );
  assert.equal(unpaid.status, 402);
  assert.ok(unpaid.headers.get("PAYMENT-REQUIRED"));

  const paid = await handleRequest(
    new Request("https://sg.example/batch", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-Key": "sg_key_1" },
      body: JSON.stringify({ diffs: [{ id: "d1", old: OLD_SCHEMA, new: NEW_SCHEMA }] }),
    }),
    { SCHEMAGATE_API_KEYS: "sg_key_1" }
  );
  assert.equal(paid.status, 200);
  const data = await paid.json();
  assert.equal(data.rail, "api_key");
  assert.equal(data.count, 1);
  assert.equal(data.breakingTotal, 0);
});

test("POST /batch verifies AND settles x402 PAYMENT-SIGNATURE and enforces 50-diff cap", async () => {
  const mockFetch = async (url) => {
    if (url.endsWith("/verify")) return new Response(JSON.stringify({ isValid: true }), { status: 200 });
    if (url.endsWith("/settle")) return new Response(JSON.stringify({ success: true, transaction: "0xtx1", network: "eip155:84532" }), { status: 200 });
    throw new Error("Unexpected URL");
  };
  const sig = btoa(JSON.stringify({ x402Version: 2, scheme: "exact", network: "eip155:84532", payload: { sig: "0x1" } }));

  const okRes = await handleRequest(
    new Request("https://sg.example/batch", {
      method: "POST",
      headers: { "Content-Type": "application/json", "PAYMENT-SIGNATURE": sig },
      body: JSON.stringify({ diffs: [{ id: "d1", old: OLD_SCHEMA, new: NEW_SCHEMA }] }),
    }),
    {},
    mockFetch
  );
  assert.equal(okRes.status, 200);
  assert.ok(okRes.headers.get("PAYMENT-RESPONSE"));
  assert.equal((await okRes.json()).rail, "x402");

  // Unsettled replay must return 402
  const replayRes = await handleRequest(
    new Request("https://sg.example/batch", {
      method: "POST",
      headers: { "Content-Type": "application/json", "PAYMENT-SIGNATURE": sig },
      body: JSON.stringify({ diffs: [{ id: "d1", old: OLD_SCHEMA, new: NEW_SCHEMA }] }),
    }),
    {},
    async (url) => url.endsWith("/verify")
      ? new Response(JSON.stringify({ isValid: true }), { status: 200 })
      : new Response(JSON.stringify({ success: false, errorReason: "Replay" }), { status: 200 })
  );
  assert.equal(replayRes.status, 402);

  const tooMany = Array.from({ length: 51 }, (_, i) => ({ id: `d${i}`, old: OLD_SCHEMA, new: NEW_SCHEMA }));
  const capRes = await handleRequest(
    new Request("https://sg.example/batch", {
      method: "POST",
      headers: { "Content-Type": "application/json", "PAYMENT-SIGNATURE": sig },
      body: JSON.stringify({ diffs: tooMany }),
    }),
    {},
    mockFetch
  );
  assert.equal(capRes.status, 400);
});
