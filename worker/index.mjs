/**
 * schema-gate Cloudflare Worker API
 * POST /diff  { old: object, new: object, strict?: boolean }
 * GET  /health
 */

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-API-Key, PAYMENT-SIGNATURE",
  "Access-Control-Expose-Headers": "PAYMENT-REQUIRED, PAYMENT-RESPONSE",
};

const MAX_BODY_BYTES = 256 * 1024;
const MAX_BATCH_DIFFS = 50;
const MAX_SIG_HEADER_BYTES = 16 * 1024;
const DEFAULT_FACILITATOR_URL = "https://x402.org/facilitator";
const DEFAULT_NETWORK = "eip155:84532";
const DEFAULT_USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const _encoder = new TextEncoder();
const _decoder = new TextDecoder("utf-8", { fatal: true });

function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ba = _encoder.encode(a);
  const bb = _encoder.encode(b);
  let diff = ba.length ^ bb.length;
  const max = Math.max(ba.length, bb.length);
  for (let i = 0; i < max; i++) {
    diff |= (i < ba.length ? ba[i] : 0) ^ (i < bb.length ? bb[i] : 0);
  }
  return diff === 0;
}

function utf8ToBase64(str) {
  const bytes = _encoder.encode(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function parsePaymentSignature(headerValue) {
  if (typeof headerValue !== "string" || !headerValue.trim() || headerValue.length > MAX_SIG_HEADER_BYTES) {
    return { ok: false, error: "Invalid or oversized PAYMENT-SIGNATURE header" };
  }
  try {
    const bin = atob(headerValue.trim());
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const parsed = JSON.parse(_decoder.decode(bytes), (k, v) => (FORBIDDEN_KEYS.has(k) ? undefined : v));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "PAYMENT-SIGNATURE must decode to a JSON object" };
    }
    if ((parsed.x402Version !== 1 && parsed.x402Version !== 2) || typeof parsed.scheme !== "string" || typeof parsed.network !== "string" || !parsed.payload || typeof parsed.payload !== "object") {
      return { ok: false, error: "Malformed x402 payment payload" };
    }
    return { ok: true, payload: parsed };
  } catch (err) {
    return { ok: false, error: `Invalid PAYMENT-SIGNATURE: ${err.message}` };
  }
}

function buildWellKnownX402(env = {}) {
  const payTo = env.PAY_TO_ADDRESS || "0x0000000000000000000000000000000000000000";
  const network = env.X402_NETWORK || DEFAULT_NETWORK;
  const facilitator = env.X402_FACILITATOR_URL || DEFAULT_FACILITATOR_URL;
  return {
    x402Version: 2,
    service: "schema-gate",
    version: "0.1.0",
    repo: "https://github.com/TheMoonlightLabs/schema-gate",
    facilitator,
    ownerConfigured: payTo !== "0x0000000000000000000000000000000000000000",
    rails: {
      x402: { enabled: true, network, asset: DEFAULT_USDC, facilitator },
      stripe: { enabled: true, authHeaders: ["X-API-Key", "Authorization: Bearer <key>"] },
    },
    resources: [
      {
        route: "POST /batch",
        description: "Batch JSON Schema & OpenAPI breaking-change diff (up to 50 pairs)",
        scheme: "exact",
        network,
        asset: DEFAULT_USDC,
        maxAmountRequired: "2000",
        priceDisplay: "$0.002 USDC",
        payTo,
      },
    ],
  };
}

export async function handleRequest(request, env = {}, fetchImpl = globalThis.fetch) {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const url = new URL(request.url);

  if (request.method === "GET" && url.pathname === "/health") {
    return json({ ok: true, service: "schema-gate", version: "0.1.0", repo: "https://github.com/TheMoonlightLabs/schema-gate" });
  }

  if (request.method === "GET" && url.pathname === "/.well-known/x402") {
    return json(buildWellKnownX402(env), 200);
  }

  if (request.method === "GET" && url.pathname === "/") {
    return json({
      service: "schema-gate",
      version: "0.1.0",
      endpoints: {
        "GET /health": "Health check",
        "GET /.well-known/x402": "x402 v2 machine-readable pricing & rail discovery manifest",
        "POST /diff": "Free: Diff { old, new, strict? } JSON Schema or OpenAPI 3.x documents",
        "POST /batch": "Paid (x402 v2 / API key): Batch diff { diffs: [{ id?, old, new, strict? }] } (max 50)",
      },
      repo: "https://github.com/TheMoonlightLabs/schema-gate",
    });
  }

  if (request.method === "POST" && url.pathname === "/batch") {
    const contentLength = Number(request.headers.get("content-length") || "0");
    if (contentLength > MAX_BODY_BYTES) {
      return json({ ok: false, error: "Payload too large (max 256KB)" }, 413);
    }
    const raw = await request.text();
    if (_encoder.encode(raw).length > MAX_BODY_BYTES) {
      return json({ ok: false, error: "Payload too large (max 256KB)" }, 413);
    }

    // 1. Timing-safe Stripe / Owner API-Key rail
    let rail = null;
    let paymentResponseHeader = null;
    const keys = (env.SCHEMAGATE_API_KEYS || "").split(",").map((k) => k.trim()).filter(Boolean);
    const auth = request.headers.get("authorization") || "";
    const apiKey = request.headers.get("x-api-key") || (auth.startsWith("Bearer ") ? auth.slice(7).trim() : "");
    if (apiKey && keys.some((k) => timingSafeEqual(apiKey, k))) {
      rail = "api_key";
    }

    // 2. x402 v2 PAYMENT-SIGNATURE rail
    if (!rail) {
      const payTo = env.PAY_TO_ADDRESS || "0x0000000000000000000000000000000000000000";
      const network = env.X402_NETWORK || DEFAULT_NETWORK;
      const facilitator = env.X402_FACILITATOR_URL || DEFAULT_FACILITATOR_URL;
      const requirement = {
        scheme: "exact",
        network,
        asset: DEFAULT_USDC,
        payTo,
        maxAmountRequired: "2000",
        resource: request.url,
        description: "Batch JSON Schema & OpenAPI breaking-change diff (up to 50 pairs)",
        maxTimeoutSeconds: 60,
      };
      const challengeBody = { x402Version: 2, error: "Payment Required", accepts: [requirement], discovery: "/.well-known/x402" };
      const headerValue = utf8ToBase64(JSON.stringify(challengeBody));

      const sigHdr = request.headers.get("payment-signature");
      if (!sigHdr) {
        return json(challengeBody, 402, { "PAYMENT-REQUIRED": headerValue });
      }
      const parsedSig = parsePaymentSignature(sigHdr);
      if (!parsedSig.ok) {
        return json({ ...challengeBody, invalidReason: parsedSig.error }, 402, { "PAYMENT-REQUIRED": headerValue });
      }
      try {
        const vRes = await fetchImpl(`${facilitator.replace(/\/+$/, "")}/verify`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ x402Version: parsedSig.payload.x402Version, paymentPayload: parsedSig.payload, paymentRequirements: requirement }),
        });
        const vData = vRes.ok ? await vRes.json() : null;
        if (!vData?.isValid) {
          return json({ ...challengeBody, invalidReason: vData?.invalidReason || "Facilitator rejected payment" }, 402, { "PAYMENT-REQUIRED": headerValue });
        }
        const sRes = await fetchImpl(`${facilitator.replace(/\/+$/, "")}/settle`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ x402Version: parsedSig.payload.x402Version, paymentPayload: parsedSig.payload, paymentRequirements: requirement }),
        });
        const sData = sRes.ok ? await sRes.json() : null;
        if (!sData?.success) {
          return json({ ...challengeBody, invalidReason: sData?.errorReason || "Facilitator settlement failed" }, 402, { "PAYMENT-REQUIRED": headerValue });
        }
        paymentResponseHeader = utf8ToBase64(JSON.stringify({
          success: true,
          transaction: sData.transaction || null,
          network: sData.network || network,
        }));
        rail = "x402";
      } catch (err) {
        return json({ ...challengeBody, invalidReason: `Facilitator unreachable: ${err.message}` }, 402, { "PAYMENT-REQUIRED": headerValue });
      }
    }

    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      return json({ ok: false, error: "Invalid JSON body" }, 400);
    }
    if (!body || !Array.isArray(body.diffs) || body.diffs.length === 0) {
      return json({ ok: false, error: "Request must include a non-empty 'diffs' array" }, 400);
    }
    if (body.diffs.length > MAX_BATCH_DIFFS) {
      return json({ ok: false, error: `Batch exceeds maximum of ${MAX_BATCH_DIFFS} diffs` }, 400);
    }

    try {
      let breakingTotal = 0;
      const results = body.diffs.map((item, idx) => {
        if (!item || !item.old || !item.new) {
          throw new Error(`Diff item ${idx} must include 'old' and 'new' schema objects`);
        }
        const res = diffSchemas(item.old, item.new, { strict: Boolean(item.strict) });
        breakingTotal += res.summary.breakingCount;
        return { id: item.id ?? `diff-${idx + 1}`, ...res };
      });
      return json(
        { ok: breakingTotal === 0, rail, count: results.length, breakingTotal, results },
        200,
        paymentResponseHeader ? { "PAYMENT-RESPONSE": paymentResponseHeader } : {}
      );
    } catch (err) {
      return json({ ok: false, error: err.message }, 400);
    }
  }

    if (request.method === "POST" && url.pathname === "/diff") {
      const contentLength = Number(request.headers.get("content-length") || "0");
      if (contentLength > MAX_BODY_BYTES) {
        return json({ ok: false, error: "Payload too large (max 256KB)" }, 413);
      }

      let raw;
      try {
        raw = await request.text();
      } catch {
        return json({ ok: false, error: "Failed to read request body" }, 400);
      }

      if (raw.length > MAX_BODY_BYTES) {
        return json({ ok: false, error: "Payload too large (max 256KB)" }, 413);
      }

      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        return json({ ok: false, error: "Invalid JSON body" }, 400);
      }

      if (!body || typeof body !== "object" || !body.old || !body.new) {
        return json({ ok: false, error: "Request must include 'old' and 'new' schema objects" }, 400);
      }

      try {
        const result = diffSchemas(body.old, body.new, { strict: Boolean(body.strict) });
        return json(result, 200);
      } catch (err) {
        return json({ ok: false, error: err.message }, 400);
      }
    }

    return json({ ok: false, error: "Not found" }, 404);
}

export default {
  async fetch(request, env) {
    return handleRequest(request, env);
  },
};

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

function diffSchemas(oldDoc, newDoc, options = {}) {
  const breaking = [];
  const nonBreaking = [];
  const strict = Boolean(options.strict);

  if (!isPlainObject(oldDoc) || !isPlainObject(newDoc)) {
    throw new TypeError("Both old and new documents must be JSON objects.");
  }

  if (isOpenApi(oldDoc) || isOpenApi(newDoc)) {
    diffOpenApi(oldDoc, newDoc, "$", breaking, nonBreaking, strict);
  } else {
    diffJsonSchema(oldDoc, newDoc, "$", breaking, nonBreaking, strict);
  }

  return {
    ok: breaking.length === 0,
    breaking,
    nonBreaking,
    summary: {
      breakingCount: breaking.length,
      nonBreakingCount: nonBreaking.length,
    },
  };
}

function isOpenApi(doc) {
  return typeof doc.openapi === "string" || isPlainObject(doc.paths);
}

function isPlainObject(val) {
  return val !== null && typeof val === "object" && !Array.isArray(val);
}

function addChange(list, rule, path, message, severity = "breaking") {
  list.push({ rule, path, message, severity });
}

function diffOpenApi(oldDoc, newDoc, basePath, breaking, nonBreaking, strict) {
  const oldPaths = isPlainObject(oldDoc.paths) ? oldDoc.paths : {};
  const newPaths = isPlainObject(newDoc.paths) ? newDoc.paths : {};
  const httpMethods = ["get", "post", "put", "patch", "delete", "options", "head"];

  for (const [route, oldItem] of Object.entries(oldPaths)) {
    const routePath = `${basePath}.paths[${JSON.stringify(route)}]`;
    if (!isPlainObject(newPaths[route])) {
      addChange(breaking, "openapi.path.removed", routePath, `Removed API path ${route}`);
      continue;
    }
    const newItem = newPaths[route];
    for (const method of httpMethods) {
      if (isPlainObject(oldItem[method]) && !isPlainObject(newItem[method])) {
        addChange(breaking, "openapi.method.removed", `${routePath}.${method}`, `Removed ${method.toUpperCase()} ${route}`);
      } else if (isPlainObject(oldItem[method]) && isPlainObject(newItem[method])) {
        diffOperation(oldItem[method], newItem[method], `${routePath}.${method}`, breaking, nonBreaking, strict);
      }
    }
  }

  for (const [route, newItem] of Object.entries(newPaths)) {
    const routePath = `${basePath}.paths[${JSON.stringify(route)}]`;
    if (!isPlainObject(oldPaths[route])) {
      addChange(nonBreaking, "openapi.path.added", routePath, `Added API path ${route}`, "info");
      continue;
    }
    const oldItem = oldPaths[route];
    for (const method of httpMethods) {
      if (!isPlainObject(oldItem[method]) && isPlainObject(newItem[method])) {
        addChange(nonBreaking, "openapi.method.added", `${routePath}.${method}`, `Added ${method.toUpperCase()} ${route}`, "info");
      }
    }
  }

  const oldSchemas = isPlainObject(oldDoc.components?.schemas) ? oldDoc.components.schemas : {};
  const newSchemas = isPlainObject(newDoc.components?.schemas) ? newDoc.components.schemas : {};
  for (const [name, oldSchema] of Object.entries(oldSchemas)) {
    const sPath = `${basePath}.components.schemas.${name}`;
    if (!isPlainObject(newSchemas[name])) {
      addChange(breaking, "openapi.component.removed", sPath, `Removed component schema ${name}`);
    } else {
      diffJsonSchema(oldSchema, newSchemas[name], sPath, breaking, nonBreaking, strict);
    }
  }
}

function diffOperation(oldOp, newOp, path, breaking, nonBreaking, strict) {
  const oldReq = oldOp.requestBody?.content?.["application/json"]?.schema;
  const newReq = newOp.requestBody?.content?.["application/json"]?.schema;
  if (isPlainObject(oldReq) && isPlainObject(newReq)) {
    diffJsonSchema(oldReq, newReq, `${path}.requestBody`, breaking, nonBreaking, strict);
  }
  const oldRes = oldOp.responses?.["200"]?.content?.["application/json"]?.schema;
  const newRes = newOp.responses?.["200"]?.content?.["application/json"]?.schema;
  if (isPlainObject(oldRes) && isPlainObject(newRes)) {
    diffJsonSchema(oldRes, newRes, `${path}.responses[200]`, breaking, nonBreaking, strict);
  }
}

function diffJsonSchema(oldS, newS, path, breaking, nonBreaking, strict = false) {
  if (!isPlainObject(oldS) || !isPlainObject(newS)) return;

  const oldTypes = normalizeTypes(oldS.type);
  const newTypes = normalizeTypes(newS.type);
  if (oldTypes.length > 0 && newTypes.length > 0) {
    for (const t of oldTypes) {
      if (!newTypes.includes(t)) {
        addChange(breaking, "schema.type.narrowed", `${path}.type`, `Type '${t}' removed (was [${oldTypes.join(", ")}], now [${newTypes.join(", ")}])`);
      }
    }
  }

  if (Array.isArray(oldS.enum) && Array.isArray(newS.enum)) {
    const newSet = new Set(newS.enum.map((v) => JSON.stringify(v)));
    for (const val of oldS.enum) {
      if (!newSet.has(JSON.stringify(val))) {
        addChange(breaking, "schema.enum.value_removed", `${path}.enum`, `Enum value ${JSON.stringify(val)} removed`);
      }
    }
  } else if (!Array.isArray(oldS.enum) && Array.isArray(newS.enum)) {
    addChange(breaking, "schema.enum.added", `${path}.enum`, `Added enum constraint where none existed`);
  }

  const oldReq = new Set(Array.isArray(oldS.required) ? oldS.required : []);
  const newReq = new Set(Array.isArray(newS.required) ? newS.required : []);
  for (const field of newReq) {
    if (!oldReq.has(field)) {
      addChange(breaking, "schema.required.added", `${path}.required`, `Field '${field}' became required`);
    }
  }
  for (const field of oldReq) {
    if (!newReq.has(field)) {
      addChange(nonBreaking, "schema.required.removed", `${path}.required`, `Field '${field}' is no longer required`, "info");
    }
  }

  const oldProps = isPlainObject(oldS.properties) ? oldS.properties : {};
  const newProps = isPlainObject(newS.properties) ? newS.properties : {};
  for (const [prop, oldPropSchema] of Object.entries(oldProps)) {
    const propPath = `${path}.properties.${prop}`;
    if (!isPlainObject(newProps[prop])) {
      addChange(breaking, "schema.property.removed", propPath, `Property '${prop}' removed`);
    } else {
      diffJsonSchema(oldPropSchema, newProps[prop], propPath, breaking, nonBreaking, strict);
    }
  }
  for (const prop of Object.keys(newProps)) {
    if (!isPlainObject(oldProps[prop])) {
      addChange(nonBreaking, "schema.property.added", `${path}.properties.${prop}`, `Property '${prop}' added`, "info");
    }
  }

  checkLowerBound(oldS.minimum, newS.minimum, `${path}.minimum`, "minimum", breaking);
  checkLowerBound(oldS.minLength, newS.minLength, `${path}.minLength`, "minLength", breaking);
  checkLowerBound(oldS.minItems, newS.minItems, `${path}.minItems`, "minItems", breaking);
  checkUpperBound(oldS.maximum, newS.maximum, `${path}.maximum`, "maximum", breaking);
  checkUpperBound(oldS.maxLength, newS.maxLength, `${path}.maxLength`, "maxLength", breaking);
  checkUpperBound(oldS.maxItems, newS.maxItems, `${path}.maxItems`, "maxItems", breaking);

  if (oldS.additionalProperties !== false && newS.additionalProperties === false) {
    addChange(breaking, "schema.additionalProperties.disallowed", `${path}.additionalProperties`, `additionalProperties changed to false`);
  }

  if (isPlainObject(oldS.items) && isPlainObject(newS.items)) {
    diffJsonSchema(oldS.items, newS.items, `${path}.items`, breaking, nonBreaking, strict);
  }

  if (strict && oldS.format !== newS.format && newS.format !== undefined) {
    addChange(breaking, "schema.format.changed", `${path}.format`, `Format changed from '${oldS.format ?? "none"}' to '${newS.format}'`);
  }
}

function normalizeTypes(t) {
  if (typeof t === "string") return [t];
  if (Array.isArray(t)) return t.filter((x) => typeof x === "string");
  return [];
}

function checkLowerBound(oldVal, newVal, path, name, breaking) {
  if (typeof newVal === "number" && (typeof oldVal !== "number" || newVal > oldVal)) {
    addChange(breaking, `schema.${name}.tightened`, path, `${name} tightened from ${oldVal ?? "none"} to ${newVal}`);
  }
}

function checkUpperBound(oldVal, newVal, path, name, breaking) {
  if (typeof newVal === "number" && (typeof oldVal !== "number" || newVal < oldVal)) {
    addChange(breaking, `schema.${name}.tightened`, path, `${name} tightened from ${oldVal ?? "none"} to ${newVal}`);
  }
}
