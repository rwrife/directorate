import { describe, expect, it } from 'vitest';
import {
  type ModelProvider,
  ModelProviderError,
  type ModelRequest,
  type ModelResponse,
  ModelRouter,
} from '../llm.js';

/**
 * Behavior every `ModelProvider` adapter must have. `create` returns a provider that answers
 * `request` with some text and no tool calls (configure a mock's script accordingly).
 */
export function describeModelProviderContract(
  name: string,
  create: () => ModelProvider,
  request: ModelRequest,
): void {
  describe(`ModelProvider contract: ${name}`, () => {
    it('answers with a well-formed response', async () => {
      const provider = create();
      const response: ModelResponse = await provider.complete(request);
      expect(response.model.startsWith(`${provider.id}/`)).toBe(true);
      expect(typeof response.message.content).toBe('string');
      expect(Array.isArray(response.message.toolCalls)).toBe(true);
      expect(['end', 'tool_calls', 'max_tokens', 'refused']).toContain(response.stopReason);
      expect(Number.isInteger(response.usage.inputTokens) && response.usage.inputTokens >= 0).toBe(
        true,
      );
      expect(
        Number.isInteger(response.usage.outputTokens) && response.usage.outputTokens >= 0,
      ).toBe(true);
      expect(response.latencyMs).toBeGreaterThanOrEqual(0);
    });

    it('is reachable through a router', async () => {
      const provider = create();
      const router = new ModelRouter([provider]);
      await expect(router.complete(request)).resolves.toMatchObject({ model: expect.any(String) });
    });

    it('rejects an aborted request without answering', async () => {
      const controller = new AbortController();
      controller.abort();
      await expect(
        create().complete({ ...request, signal: controller.signal }),
      ).rejects.toMatchObject({
        kind: 'aborted',
      });
      await expect(
        create().complete({ ...request, signal: controller.signal }),
      ).rejects.toBeInstanceOf(ModelProviderError);
    });
  });
}
