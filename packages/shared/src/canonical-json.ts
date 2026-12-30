/**
 * Canonical JSON: a deterministic serialization used for hashing and signing.
 *
 * Follows RFC 8785 (JCS): object keys sorted by UTF-16 code unit, no insignificant whitespace,
 * ECMAScript number and string serialization. Only plain JSON values are accepted, so the same
 * logical value always produces the same bytes on every office.
 */

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

export class CanonicalJsonError extends TypeError {
  constructor(message: string, path: string) {
    super(`${message} at ${path || '<root>'}`);
    this.name = 'CanonicalJsonError';
  }
}

export function canonicalJson(value: unknown): string {
  return serialize(value, '', new Set());
}

function serialize(value: unknown, path: string, seen: Set<object>): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'string':
      return JSON.stringify(value);
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) throw new CanonicalJsonError('Non-finite number', path);
      return JSON.stringify(value);
    case 'object':
      break;
    default:
      throw new CanonicalJsonError(`Unsupported type ${typeof value}`, path);
  }

  const obj = value as object;
  if (seen.has(obj)) throw new CanonicalJsonError('Circular reference', path);
  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      const items = obj.map((item, i) => {
        if (item === undefined)
          throw new CanonicalJsonError('Undefined array item', `${path}[${i}]`);
        return serialize(item, `${path}[${i}]`, seen);
      });
      return `[${items.join(',')}]`;
    }
    const proto = Object.getPrototypeOf(obj);
    if (proto !== Object.prototype && proto !== null) {
      throw new CanonicalJsonError('Only plain objects are allowed', path);
    }
    const record = obj as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of Object.keys(record).sort()) {
      const child = record[key];
      if (child === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${serialize(child, path ? `${path}.${key}` : key, seen)}`);
    }
    return `{${parts.join(',')}}`;
  } finally {
    seen.delete(obj);
  }
}
