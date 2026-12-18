export interface CompletionRequest {
  model: string;
  system: string;
  prompt: string;
  /** Aborts the request (the analysis was stopped). */
  signal?: AbortSignal;
}

export interface ModelChoice {
  /** Value passed as the model. */
  id: string;
  name: string;
}

/** A text LLM that answers text prompts. */
export interface TextLlmProvider {
  readonly id: string;
  readonly label: string;
  isConfigured(): Promise<boolean>;
  listModels(): Promise<ModelChoice[]>;
  complete(request: CompletionRequest): Promise<string>;
}

/** The answer of a completion, or an error when the agent answered nothing. */
export function completionText(text: string): string {
  if (!text.trim()) throw new Error('The model returned an empty answer');
  return text;
}
