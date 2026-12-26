/**
 * Core JSON Schema & OpenAPI 3.x breaking-change detector.
 * Zero dependencies, pure ES module (works in Node.js 22 and Cloudflare Workers).
 */

export function diffSchemas(oldDoc, newDoc, options = {}) {
  const breaking = [];
  const nonBreaking = [];
  const strict = Boolean(options.strict);

  if (!isPlainObject(oldDoc) || !isPlainObject(newDoc)) {
    throw new TypeError("Both old and new documents must be JSON objects.");
  }

  // Detect OpenAPI 3.x vs plain JSON Schema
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
        addChange(
          breaking,
          "openapi.method.removed",
          `${routePath}.${method}`,
          `Removed ${method.toUpperCase()} ${route}`
        );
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
        addChange(
          nonBreaking,
          "openapi.method.added",
          `${routePath}.${method}`,
          `Added ${method.toUpperCase()} ${route}`,
          "info"
        );
      }
    }
  }

  // Diff components.schemas if present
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

export function diffJsonSchema(oldS, newS, path, breaking, nonBreaking, strict = false) {
  if (!isPlainObject(oldS) || !isPlainObject(newS)) return;

  // 1. Type narrowing / change
  const oldTypes = normalizeTypes(oldS.type);
  const newTypes = normalizeTypes(newS.type);
  if (oldTypes.length > 0 && newTypes.length > 0) {
    for (const t of oldTypes) {
      if (!newTypes.includes(t)) {
        addChange(
          breaking,
          "schema.type.narrowed",
          `${path}.type`,
          `Type '${t}' removed (was [${oldTypes.join(", ")}], now [${newTypes.join(", ")}])`
        );
      }
    }
  }

  // 2. Enum values removed
  if (Array.isArray(oldS.enum) && Array.isArray(newS.enum)) {
    const newSet = new Set(newS.enum.map((v) => JSON.stringify(v)));
    for (const val of oldS.enum) {
      if (!newSet.has(JSON.stringify(val))) {
        addChange(
          breaking,
          "schema.enum.value_removed",
          `${path}.enum`,
          `Enum value ${JSON.stringify(val)} removed`
        );
      }
    }
  } else if (!Array.isArray(oldS.enum) && Array.isArray(newS.enum)) {
    addChange(breaking, "schema.enum.added", `${path}.enum`, `Added enum constraint where none existed`);
  }

  // 3. Required fields added
  const oldReq = new Set(Array.isArray(oldS.required) ? oldS.required : []);
  const newReq = new Set(Array.isArray(newS.required) ? newS.required : []);
  for (const field of newReq) {
    if (!oldReq.has(field)) {
      addChange(
        breaking,
        "schema.required.added",
        `${path}.required`,
        `Field '${field}' became required`
      );
    }
  }
  for (const field of oldReq) {
    if (!newReq.has(field)) {
      addChange(
        nonBreaking,
        "schema.required.removed",
        `${path}.required`,
        `Field '${field}' is no longer required`,
        "info"
      );
    }
  }

  // 4. Properties removed or added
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
      addChange(
        nonBreaking,
        "schema.property.added",
        `${path}.properties.${prop}`,
        `Property '${prop}' added`,
        "info"
      );
    }
  }

  // 5. Numeric & string bounds tightened
  checkLowerBound(oldS.minimum, newS.minimum, `${path}.minimum`, "minimum", breaking);
  checkLowerBound(oldS.minLength, newS.minLength, `${path}.minLength`, "minLength", breaking);
  checkLowerBound(oldS.minItems, newS.minItems, `${path}.minItems`, "minItems", breaking);

  checkUpperBound(oldS.maximum, newS.maximum, `${path}.maximum`, "maximum", breaking);
  checkUpperBound(oldS.maxLength, newS.maxLength, `${path}.maxLength`, "maxLength", breaking);
  checkUpperBound(oldS.maxItems, newS.maxItems, `${path}.maxItems`, "maxItems", breaking);

  // 6. additionalProperties tightened
  if (oldS.additionalProperties !== false && newS.additionalProperties === false) {
    addChange(
      breaking,
      "schema.additionalProperties.disallowed",
      `${path}.additionalProperties`,
      `additionalProperties changed to false`
    );
  }

  // 7. Array items
  if (isPlainObject(oldS.items) && isPlainObject(newS.items)) {
    diffJsonSchema(oldS.items, newS.items, `${path}.items`, breaking, nonBreaking, strict);
  }

  // 8. Strict mode: format changes
  if (strict && oldS.format !== newS.format && newS.format !== undefined) {
    addChange(
      breaking,
      "schema.format.changed",
      `${path}.format`,
      `Format changed from '${oldS.format ?? "none"}' to '${newS.format}'`
    );
  }
}

function normalizeTypes(t) {
  if (typeof t === "string") return [t];
  if (Array.isArray(t)) return t.filter((x) => typeof x === "string");
  return [];
}

function checkLowerBound(oldVal, newVal, path, name, breaking) {
  if (typeof newVal === "number" && (typeof oldVal !== "number" || newVal > oldVal)) {
    addChange(
      breaking,
      `schema.${name}.tightened`,
      path,
      `${name} tightened from ${oldVal ?? "none"} to ${newVal}`
    );
  }
}

function checkUpperBound(oldVal, newVal, path, name, breaking) {
  if (typeof newVal === "number" && (typeof oldVal !== "number" || newVal < oldVal)) {
    addChange(
      breaking,
      `schema.${name}.tightened`,
      path,
      `${name} tightened from ${oldVal ?? "none"} to ${newVal}`
    );
  }
}
