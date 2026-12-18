import type {
  AgentModel,
  AgentProvider as AgentId,
  MediaIngestClient,
} from '../media-ingest/media-ingest-client.js';
import type { SettingsReader } from '../settings/settings-store.js';
import {
  type CompletionRequest,
  type TextLlmProvider,
  completionText,
} from './text-llm-provider.js';

/**
 * A subscription agent (Codex, Claude Code) that Media Ingest runs headless (`codex exec`,
 * `claude -p`) under its own login, so text prompts use the subscription instead of an API key.
 */
export class AgentProvider implements TextLlmProvider {
  constructor(
    private readonly settings: SettingsReader,
    private readonly mediaIngest: Pick<MediaIngestClient, 'agentModels' | 'complete'>,
    readonly id: AgentId,
    readonly label: string,
  ) {}

  async isConfigured(): Promise<boolean> {
    const [url, token] = await Promise.all([
      this.settings.get('media_ingest_url'),
      this.settings.get('media_ingest_token'),
    ]);
    return Boolean(url && token);
  }

  listModels(): Promise<AgentModel[]> {
    return this.mediaIngest.agentModels(this.id);
  }

  async complete({ model, system, prompt, signal }: CompletionRequest): Promise<string> {
    const text = await this.mediaIngest.complete(
      { provider: this.id, model, instructions: system, input: prompt },
      signal,
    );
    return completionText(text);
  }
}
