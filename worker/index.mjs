/**
 * schema-gate Cloudflare Worker API
 * POST /diff  { old: object, new: object, strict?: boolean }
 * GET  /health
 */

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

const MAX_BODY_BYTES = 256 * 1024;

export default {
  async fetch(request) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      return json({ ok: true, service: "schema-gate", version: "0.1.0" });
    }

    if (request.method === "GET" && url.pathname === "/") {
      return json({
        service: "schema-gate",
        version: "0.1.0",
        endpoints: {
          "GET /health": "Health check",
          "POST /diff": "Diff { old, new, strict? } JSON Schema or OpenAPI 3.x documents",
        },
        repo: "https://github.com/TheMoonlightLabs/schema-gate",
      });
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
  },
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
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
