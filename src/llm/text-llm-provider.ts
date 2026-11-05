export interface CompletionRequest {
  model: string;
  system: string;
  prompt: string;
}

/** A text LLM called directly by this service (media goes to Media Ingest instead). */
export interface TextLlmProvider {
  readonly id: string;
  readonly label: string;
  isConfigured(): Promise<boolean>;
  listModels(): Promise<string[]>;
  complete(request: CompletionRequest): Promise<string>;
}
