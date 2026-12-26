import test from "node:test";
import assert from "node:assert/strict";
import { diffSchemas } from "../src/diff.mjs";

test("detects removed property and newly required field", () => {
  const oldS = {
    type: "object",
    required: ["id"],
    properties: {
      id: { type: "string" },
      email: { type: "string" },
    },
  };
  const newS = {
    type: "object",
    required: ["id", "role"],
    properties: {
      id: { type: "string" },
      role: { type: "string" },
    },
  };

  const res = diffSchemas(oldS, newS);
  assert.equal(res.ok, false);
  assert.equal(res.summary.breakingCount, 2);
  assert.ok(res.breaking.some((b) => b.rule === "schema.property.removed"));
  assert.ok(res.breaking.some((b) => b.rule === "schema.required.added"));
  assert.ok(res.nonBreaking.some((n) => n.rule === "schema.property.added"));
});

test("detects narrowed type, removed enum, and tightened bounds", () => {
  const oldS = {
    type: "object",
    properties: {
      score: { type: ["number", "null"], minimum: 0, maximum: 100 },
      status: { type: "string", enum: ["open", "closed", "pending"] },
    },
  };
  const newS = {
    type: "object",
    properties: {
      score: { type: "number", minimum: 10, maximum: 90 },
      status: { type: "string", enum: ["open", "closed"] },
    },
  };

  const res = diffSchemas(oldS, newS);
  assert.equal(res.ok, false);
  assert.equal(res.summary.breakingCount, 4);
});

test("detects OpenAPI removed path and method", () => {
  const oldApi = {
    openapi: "3.0.3",
    paths: {
      "/users": { get: {}, post: {} },
      "/legacy": { get: {} },
    },
  };
  const newApi = {
    openapi: "3.0.3",
    paths: {
      "/users": { get: {} },
      "/v2/users": { get: {} },
    },
  };

  const res = diffSchemas(oldApi, newApi);
  assert.equal(res.ok, false);
  assert.equal(res.summary.breakingCount, 2);
  assert.equal(res.summary.nonBreakingCount, 1);
});

test("passes when only non-breaking additions occur", () => {
  const oldS = { type: "object", required: ["id"], properties: { id: { type: "string" } } };
  const newS = {
    type: "object",
    required: ["id"],
    properties: { id: { type: "string" }, note: { type: "string" } },
  };
  const res = diffSchemas(oldS, newS);
  assert.equal(res.ok, true);
  assert.equal(res.summary.breakingCount, 0);
  assert.equal(res.summary.nonBreakingCount, 1);
});
