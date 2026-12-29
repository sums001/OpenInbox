// Core RFC 8620/8621 types, capability URNs, error types, result-reference resolution, and
// PatchObject utilities shared across JMAP method handlers.

export const CAP_CORE = 'urn:ietf:params:jmap:core';
export const CAP_MAIL = 'urn:ietf:params:jmap:mail';
export const CAP_SUBMISSION = 'urn:ietf:params:jmap:submission';

export const SUPPORTED_CAPABILITIES = new Set([CAP_CORE, CAP_MAIL, CAP_SUBMISSION]);

export type JsonObject = Record<string, unknown>;
export type Invocation = [string, JsonObject, string];

export interface SetError {
  type: string;
  description?: string;
  properties?: string[];
  existingId?: string;
}

export class JmapMethodError extends Error {
  constructor(
    public readonly type: string,
    description?: string,
    public readonly extra?: JsonObject,
  ) {
    super(description ?? type);
    this.name = 'JmapMethodError';
  }
}

export function isoDate(ms: number): string {
  return new Date(ms).toISOString();
}

export function parseIsoDate(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

export function resolveCreationId(id: string, createdIds: Record<string, string>): string {
  if (id.startsWith('#')) {
    const key = id.slice(1);
    if (key in createdIds) return createdIds[key];
  }
  return id;
}

// RFC 6901 JSON Pointer with RFC 8620 Section 3.7 '*' wildcard support for arrays.
function unescapePointer(token: string): string {
  return token.replace(/~1/g, '/').replace(/~0/g, '~');
}

function evalPointer(value: unknown, pointer: string): unknown {
  if (pointer === '') return value;
  if (!pointer.startsWith('/')) throw new JmapMethodError('invalidResultReference', `Invalid JSON pointer: ${pointer}`);
  const tokens = pointer.slice(1).split('/').map(unescapePointer);
  return evalTokens(value, tokens);
}

function evalTokens(current: unknown, tokens: string[]): unknown {
  if (!tokens.length) return current;
  const [head, ...rest] = tokens;
  if (head === '*') {
    if (!Array.isArray(current)) throw new JmapMethodError('invalidResultReference', 'Wildcard "*" can only be applied to an array.');
    const out: unknown[] = [];
    for (const item of current) {
      const resolved = evalTokens(item, rest);
      if (Array.isArray(resolved)) out.push(...resolved);
      else if (resolved !== undefined) out.push(resolved);
    }
    return out;
  }
  if (Array.isArray(current)) {
    const idx = Number(head);
    if (!Number.isInteger(idx) || idx < 0 || idx >= current.length) {
      throw new JmapMethodError('invalidResultReference', `Array index out of bounds: ${head}`);
    }
    return evalTokens(current[idx], rest);
  }
  if (current !== null && typeof current === 'object') {
    const obj = current as JsonObject;
    if (!(head in obj)) throw new JmapMethodError('invalidResultReference', `Property not found in reference: ${head}`);
    return evalTokens(obj[head], rest);
  }
  throw new JmapMethodError('invalidResultReference', `Cannot traverse "${head}" on primitive value.`);
}

// RFC 8620 Section 3.7: resolve `#prop` back-references against prior methodResponses in the batch.
export function resolveArgs(rawArgs: JsonObject, responses: Invocation[]): JsonObject {
  const out: JsonObject = {};
  for (const [key, val] of Object.entries(rawArgs)) {
    if (!key.startsWith('#')) {
      if (key in out) throw new JmapMethodError('invalidArguments', `Duplicate argument "${key}" and "#${key}".`);
      out[key] = val;
      continue;
    }
    const target = key.slice(1);
    if (target in rawArgs) throw new JmapMethodError('invalidArguments', `Both "${target}" and "#${target}" were provided.`);
    if (!val || typeof val !== 'object' || Array.isArray(val)) {
      throw new JmapMethodError('invalidResultReference', `Invalid result reference for "${key}".`);
    }
    const ref = val as JsonObject;
    if (typeof ref.resultOf !== 'string' || typeof ref.name !== 'string' || typeof ref.path !== 'string') {
      throw new JmapMethodError('invalidResultReference', `Result reference "${key}" must include resultOf, name and path.`);
    }
    const prev = responses.find((r) => r[2] === ref.resultOf && r[0] === ref.name);
    if (!prev) {
      throw new JmapMethodError('invalidResultReference', `No prior response matching resultOf="${ref.resultOf}" name="${ref.name}".`);
    }
    out[target] = evalPointer(prev[1], ref.path);
  }
  return out;
}

// RFC 8620 Section 5.3 PatchObject helper (handles nested `/` keys and `null` deletion).
export function applyPatch(base: JsonObject, patch: JsonObject): JsonObject {
  const result: JsonObject = structuredClone(base);
  for (const [rawPath, val] of Object.entries(patch)) {
    if (!rawPath.includes('/')) {
      if (val === null) delete result[rawPath];
      else result[rawPath] = val;
      continue;
    }
    const parts = rawPath.split('/').map(unescapePointer);
    let cursor = result;
    for (let i = 0; i < parts.length - 1; i++) {
      const part = parts[i];
      if (!cursor[part] || typeof cursor[part] !== 'object' || Array.isArray(cursor[part])) {
        cursor[part] = {};
      }
      cursor = cursor[part] as JsonObject;
    }
    const leaf = parts[parts.length - 1];
    if (val === null) delete cursor[leaf];
    else cursor[leaf] = val;
  }
  return result;
}

export function pickProperties(obj: JsonObject, properties?: unknown): JsonObject {
  if (!Array.isArray(properties)) return obj;
  const out: JsonObject = { id: obj.id };
  for (const p of properties) {
    if (typeof p === 'string' && p in obj) out[p] = obj[p];
  }
  return out;
}

export function asStringArray(value: unknown): string[] | null {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value)) throw new JmapMethodError('invalidArguments', 'Expected an array of strings.');
  return value.filter((v): v is string => typeof v === 'string');
}

export function asNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}
