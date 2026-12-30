import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { insertYamlKeys, parseYaml, splitFrontmatter, validate } from './company-files.js';

describe('splitFrontmatter', () => {
  it('splits frontmatter from the body, with LF or CRLF line endings', () => {
    expect(splitFrontmatter('---\na: 1\nb: 2\n---\nBody\n')).toEqual({
      frontmatter: 'a: 1\nb: 2',
      body: 'Body\n',
    });
    expect(splitFrontmatter('---\r\na: 1\r\n---\r\nBody')).toEqual({
      frontmatter: 'a: 1',
      body: 'Body',
    });
    expect(splitFrontmatter('---\na: 1\n---')).toEqual({ frontmatter: 'a: 1', body: '' });
  });

  it('returns null without frontmatter', () => {
    expect(splitFrontmatter('# Title\n---\n')).toBeNull();
    expect(splitFrontmatter('---\nunterminated\n')).toBeNull();
  });
});

describe('parseYaml', () => {
  it('parses a document', () => {
    expect(parseYaml('a: [1, 2]\nb: null\n')).toEqual({ ok: true, value: { a: [1, 2], b: null } });
  });

  it('reports the first error with its position', () => {
    const result = parseYaml('a: 1\na: 2\n');
    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toMatch(/^Map keys must be unique at line 2/);
    expect(parseYaml('a: [1, 2\n').ok).toBe(false);
  });
});

describe('validate', () => {
  it('names the field of the first problem', () => {
    const schema = z.strictObject({ inner: z.strictObject({ n: z.number() }) });
    expect(validate(schema, { inner: { n: 1 } })).toEqual({ ok: true, value: { inner: { n: 1 } } });
    expect(validate(schema, { inner: { n: 'x' } })).toEqual({
      ok: false,
      reason: 'inner.n: Invalid input: expected number, received string',
    });
  });
});

describe('insertYamlKeys', () => {
  const text = '# Settings\nschema: 1\n\n# How much to ask first\nautonomy: balanced\n';

  it('inserts keys at a position and keeps comments', () => {
    expect(insertYamlKeys(text, { name: 'Acme', slug: 'acme' }, 1)).toBe(
      '# Settings\nschema: 1\nname: Acme\nslug: acme\n\n# How much to ask first\nautonomy: balanced\n',
    );
  });

  it('replaces existing keys in place', () => {
    expect(insertYamlKeys(text, { autonomy: 'supervised' }, 0)).toBe(
      '# Settings\nschema: 1\n\n# How much to ask first\nautonomy: supervised\n',
    );
  });

  it('only edits mappings', () => {
    expect(() => insertYamlKeys('- a\n- b\n', { x: 1 })).toThrow('Expected a YAML mapping');
  });
});
