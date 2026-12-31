import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  allowanceSettings,
  companyDefaultsSchema,
  DEFAULT_RUNTIME_LIMITS,
  insertYamlKeys,
  knowledgeSettings,
  parseYaml,
  placementSettings,
  runtimeLimits,
  splitFrontmatter,
  validate,
} from './company-files.js';

describe('runtimeLimits', () => {
  const base = {
    schema: 1,
    autonomy: 'balanced',
    models: { default: 'mock/scripted' },
    budget: { tokens_per_month: null, warn_at: 0.8, pause_at: 1 },
    concurrency: { max_active_agents: 3 },
  };

  it('uses the defaults unless company.yaml overrides them', () => {
    const plain = validate(companyDefaultsSchema, base);
    if (!plain.ok) throw new Error(plain.reason);
    expect(runtimeLimits(plain.value)).toEqual({ ...DEFAULT_RUNTIME_LIMITS, maxActiveAgents: 3 });

    const custom = validate(companyDefaultsSchema, {
      ...base,
      runtime: { max_model_calls_per_wake: 4, max_hops: 2, heartbeat_minutes: 15 },
    });
    if (!custom.ok) throw new Error(custom.reason);
    expect(runtimeLimits(custom.value)).toMatchObject({
      maxModelCallsPerWake: 4,
      maxHops: 2,
      maxWakesPerHour: 30,
      heartbeatMinutes: 15,
    });

    const invalid = validate(companyDefaultsSchema, { ...base, runtime: { max_hops: 0 } });
    expect(invalid).toMatchObject({
      ok: false,
      reason: expect.stringContaining('runtime.max_hops'),
    });
    expect(validate(companyDefaultsSchema, { ...base, runtime: { typo: 1 } }).ok).toBe(false);
  });

  it('reads how long questions wait, when the curator reviews, and how search works', () => {
    const settings = (knowledge?: unknown) => {
      const config = validate(companyDefaultsSchema, { ...base, knowledge });
      return config.ok ? knowledgeSettings(config.value) : config.reason;
    };
    expect(settings()).toEqual({
      answerMinutes: 60,
      reviewBatch: 5,
      reviewHours: 24,
      staleDays: 90,
      messageDays: 90,
      embeddingModel: null,
      embedRestricted: false,
    });
    expect(
      settings({
        answer_minutes: 15,
        review_batch: 2,
        review_hours: 6,
        stale_days: 30,
        message_days: 7,
        embedding_model: 'ollama/nomic-embed-text',
        embed_restricted: true,
      }),
    ).toEqual({
      answerMinutes: 15,
      reviewBatch: 2,
      reviewHours: 6,
      staleDays: 30,
      messageDays: 7,
      embeddingModel: 'ollama/nomic-embed-text',
      embedRestricted: true,
    });
    expect(settings({ embedding_model: 'nomic' })).toMatch(/knowledge\.embedding_model/);
    expect(settings({ review_batch: 11 })).toMatch(/knowledge\.review_batch/);
    expect(settings({ answer_minutes: 0 })).toMatch(/knowledge\.answer_minutes/);
    expect(settings({ answer_minutes: 1.5 })).toMatch(/knowledge\.answer_minutes/);
    expect(settings({ typo: 1 })).toMatch(/knowledge/);
  });

  it('reads how long an office may go unheard from before it is away, and before its agents move', () => {
    const settings = (placement?: unknown) => {
      const config = validate(companyDefaultsSchema, { ...base, placement });
      return config.ok ? placementSettings(config.value) : config.reason;
    };
    expect(settings()).toEqual({ awayMinutes: 60, fallbackMinutes: 30 });
    expect(settings({ away_minutes: 15, fallback_minutes: 5 })).toEqual({
      awayMinutes: 15,
      fallbackMinutes: 5,
    });
    expect(settings({ away_minutes: 0 })).toMatch(/^placement\.away_minutes/);
    expect(settings({ fallback_minutes: 10_081 })).toMatch(/^placement\.fallback_minutes/);
    expect(settings({ fallback: 1 })).toMatch(/^placement/);
  });

  it('reads how long an office may go unheard from before the others spend only their share', () => {
    const settings = (allowances?: unknown) => {
      const config = validate(companyDefaultsSchema, { ...base, allowances });
      return config.ok ? allowanceSettings(config.value) : config.reason;
    };
    expect(settings()).toEqual({ apartMinutes: 5 });
    expect(settings({ apart_minutes: 2 })).toEqual({ apartMinutes: 2 });
    expect(settings({ apart_minutes: 0 })).toMatch(/^allowances\.apart_minutes/);
    expect(settings({ apart: 1 })).toMatch(/^allowances/);
  });
});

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
