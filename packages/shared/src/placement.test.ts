import { describe, expect, it } from 'vitest';
import { agentFrontmatterSchema, parseYaml, splitFrontmatter, validate } from './company-files.js';
import { parseInstallConfig } from './install-config.js';
import { LABELS_MAX, officeCapabilitiesSchema } from './placement.js';

function agentFile(placement: string): unknown {
  const text = [
    '---',
    'handle: builder',
    'name: Builder',
    'role: builder',
    'tier: 3',
    'department: eng',
    'reports_to: eng-head',
    placement,
    '---',
    'You build things.',
  ].join('\n');
  const split = splitFrontmatter(text);
  if (!split) throw new Error('No frontmatter');
  const parsed = parseYaml(split.frontmatter);
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.value;
}

describe('placement', () => {
  it('reads where an agent may work from its file, keeping label values as text', () => {
    const parsed = validate(
      agentFrontmatterSchema,
      agentFile(
        [
          'placement:',
          '  requires:',
          '    os: linux',
          '    tools: [docker]',
          '    labels: { gpu: true, vram: 24 }',
          '  prefers:',
          '    labels: { location: home-lan }',
          '  pin: Desk',
        ].join('\n'),
      ),
    );
    expect(parsed.ok && parsed.value.placement).toEqual({
      requires: { os: 'linux', tools: ['docker'], labels: { gpu: 'true', vram: '24' } },
      prefers: { labels: { location: 'home-lan' } },
      pin: 'Desk',
    });
    const problem = (placement: string) => {
      const result = validate(agentFrontmatterSchema, agentFile(placement));
      return result.ok ? null : result.reason;
    };
    expect(problem('placement:\n  requires:\n    gpu: true')).toMatch(/^placement\.requires/);
    expect(problem('placement:\n  requires:\n    labels: { GPU: yes }')).toMatch(
      /^placement\.requires\.labels/,
    );
    expect(problem('placement:\n  pin: "  "')).toMatch(/^placement\.pin/);
  });

  it("reads this office's labels from config.yaml", () => {
    const labels = (text: string) => {
      const parsed = parseInstallConfig(`schema: 1\n${text}`);
      return parsed.ok ? parsed.value.office?.labels : parsed.reason;
    };
    expect(labels('office:\n  labels:\n    gpu: rtx-4090\n    vram: 24\n    lan: true\n')).toEqual({
      gpu: 'rtx-4090',
      vram: '24',
      lan: 'true',
    });
    expect(labels('office: {}\n')).toEqual({});
    expect(labels('')).toBeUndefined();
    expect(labels('office:\n  name: Desk\n')).toMatch(/^office: /);
    expect(labels('office:\n  labels:\n    gpu: ""\n')).toMatch(/^office\.labels\.gpu: /);
    const many = Array.from({ length: LABELS_MAX + 1 }, (_, i) => `    l${i}: x`).join('\n');
    expect(labels(`office:\n  labels:\n${many}\n`)).toBe(
      `office.labels: At most ${LABELS_MAX} labels`,
    );
  });

  it('holds what an office advertises to the same rules', () => {
    const capabilities = {
      os: 'linux',
      arch: 'x64',
      providers: ['mock'],
      tools: ['git'],
      labels: { gpu: 'rtx-4090' },
    };
    expect(officeCapabilitiesSchema.safeParse(capabilities).success).toBe(true);
    for (const wrong of [
      { ...capabilities, labels: { gpu: 24 } },
      { ...capabilities, labels: { 'Has Space': 'x' } },
      { ...capabilities, os: 'Linux' },
      { ...capabilities, providers: ['Mock'] },
      { ...capabilities, extra: true },
    ]) {
      expect(officeCapabilitiesSchema.safeParse(wrong).success).toBe(false);
    }
  });
});
