import { describe, expect, it } from 'vitest';
import { parseInstallConfig } from './install-config.js';

describe('install config', () => {
  it('reads providers, and treats an empty file as the default', () => {
    const parsed = parseInstallConfig(
      [
        'schema: 1',
        'providers:',
        '  openai:',
        '    kind: openai-compatible',
        '    base_url: https://api.openai.com/v1',
        '    api_key_env: OPENAI_API_KEY',
        '    requests_per_minute: 15',
        '  ollama:',
        '    kind: openai-compatible',
        '    base_url: http://127.0.0.1:11434/v1',
      ].join('\n'),
    );
    expect(parsed).toEqual({
      ok: true,
      value: {
        schema: 1,
        providers: {
          openai: {
            kind: 'openai-compatible',
            base_url: 'https://api.openai.com/v1',
            api_key_env: 'OPENAI_API_KEY',
            requests_per_minute: 15,
          },
          ollama: { kind: 'openai-compatible', base_url: 'http://127.0.0.1:11434/v1' },
        },
      },
    });
    expect(parseInstallConfig('  \n')).toEqual({ ok: true, value: { schema: 1, providers: {} } });
    expect(parseInstallConfig('schema: 1\n')).toEqual({
      ok: true,
      value: { schema: 1, providers: {} },
    });
  });

  it('names the first problem', () => {
    const problem = (text: string) => {
      const parsed = parseInstallConfig(text);
      return parsed.ok ? null : parsed.reason;
    };
    const provider = (fields: string, id = 'local') =>
      `schema: 1\nproviders:\n  ${id}:\n${fields
        .split('\n')
        .map((line) => `    ${line}`)
        .join('\n')}\n`;
    expect(problem('schema: 2\n')).toMatch(/^schema: /);
    expect(problem('schema: 1\nproviders: [\n')).toBeTruthy();
    expect(problem(provider('kind: anthropic\nbase_url: https://x.test'))).toMatch(
      /^providers\.local\.kind: /,
    );
    expect(problem(provider('kind: openai-compatible\nbase_url: ftp://x.test'))).toBe(
      'providers.local.base_url: Expected an http or https URL',
    );
    expect(
      problem(provider('kind: openai-compatible\nbase_url: https://x.test\napi_key_env: my-key')),
    ).toBe('providers.local.api_key_env: Expected an environment variable name');
    expect(
      problem(
        provider('kind: openai-compatible\nbase_url: https://x.test\nrequests_per_minute: 0'),
      ),
    ).toMatch(/^providers\.local\.requests_per_minute: /);
    expect(problem(provider('kind: openai-compatible\nbase_url: https://x.test', 'mock'))).toBe(
      'providers.mock: This provider is built in',
    );
    expect(
      problem(provider('kind: openai-compatible\nbase_url: https://x.test', 'Open_AI')),
    ).toMatch(/^providers\.Open_AI: Use lowercase/);
    expect(
      problem(provider('kind: openai-compatible\nbase_url: https://x.test\napi_key: sk-123')),
    ).toMatch(/^providers\.local: /);
  });
});
