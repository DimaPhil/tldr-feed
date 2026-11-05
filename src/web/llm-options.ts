import type { LlmRegistry } from '../llm/llm-registry.js';
import type { ProviderOption } from './views/components/prompt-row.js';

/** LLM providers for selects; unconfigured ones are marked. */
export async function llmOptions(llms: LlmRegistry): Promise<ProviderOption[]> {
  return Promise.all(
    llms.list().map(async (provider) => ({
      id: provider.id,
      label: (await provider.isConfigured()) ? provider.label : `${provider.label} (no key)`,
    })),
  );
}
