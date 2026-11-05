import { UserError } from '../lib/errors.js';
import type { TextLlmProvider } from './text-llm-provider.js';

const MODELS_TTL_MS = 10 * 60 * 1000;

export class LlmRegistry {
  private readonly providers: Map<string, TextLlmProvider>;
  private readonly modelCache = new Map<string, { at: number; models: string[] }>();

  constructor(providers: TextLlmProvider[]) {
    this.providers = new Map(providers.map((provider) => [provider.id, provider]));
  }

  list(): TextLlmProvider[] {
    return [...this.providers.values()];
  }

  get(id: string): TextLlmProvider {
    const provider = this.providers.get(id);
    if (!provider) throw new UserError(`Unknown LLM provider "${id}"`);
    return provider;
  }

  /** Model ids for a provider, cached; empty when the provider is not configured or unreachable. */
  async models(id: string): Promise<string[]> {
    const cached = this.modelCache.get(id);
    if (cached && Date.now() - cached.at < MODELS_TTL_MS) return cached.models;
    const provider = this.get(id);
    if (!(await provider.isConfigured())) return [];
    const models = await provider.listModels().catch(() => []);
    if (models.length > 0) this.modelCache.set(id, { at: Date.now(), models });
    return models;
  }
}
