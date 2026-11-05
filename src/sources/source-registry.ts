import { UserError } from '../lib/errors.js';
import type { SourceProvider } from './source-provider.js';

export class SourceRegistry {
  private readonly providers: Map<string, SourceProvider>;

  constructor(providers: SourceProvider[]) {
    this.providers = new Map(providers.map((provider) => [provider.id, provider]));
  }

  list(): SourceProvider[] {
    return [...this.providers.values()];
  }

  get(id: string): SourceProvider {
    const provider = this.providers.get(id);
    if (!provider) throw new UserError(`Unknown source "${id}"`);
    return provider;
  }
}
