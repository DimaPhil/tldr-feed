import { UserError, errorMessage } from '../lib/errors.js';
import type { ModelChoice, TextLlmProvider } from './text-llm-provider.js';

const MODELS_TTL_MS = 10 * 60 * 1000;

export class LlmRegistry {
  private readonly providers: Map<string, TextLlmProvider>;
  private readonly modelCache = new Map<string, { at: number; models: ModelChoice[] }>();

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

  /**
   * Model choices for a provider, cached; empty when the provider is not configured. Throws when
   * the provider can't be reached, so the form shows why the list is empty.
   */
  async models(id: string): Promise<ModelChoice[]> {
    const cached = this.modelCache.get(id);
    if (cached && Date.now() - cached.at < MODELS_TTL_MS) return cached.models;
    const provider = this.get(id);
    if (!(await provider.isConfigured())) return [];
    let models: ModelChoice[];
    try {
      models = await provider.listModels();
    } catch (error) {
      throw new UserError(`Could not list ${provider.label} models: ${errorMessage(error)}`);
    }
    if (models.length > 0) this.modelCache.set(id, { at: Date.now(), models });
    return models;
  }

  /** Settings changed (Media Ingest URL or token): model lists may differ now. */
  forgetModels(): void {
    this.modelCache.clear();
  }
}
