export interface CompletionRequest {
  model: string;
  system: string;
  prompt: string;
  /** Aborts the request (the analysis was stopped). */
  signal?: AbortSignal;
}

/** A text LLM called directly by this service (media goes to Media Ingest instead). */
export interface TextLlmProvider {
  readonly id: string;
  readonly label: string;
  isConfigured(): Promise<boolean>;
  listModels(): Promise<string[]>;
  complete(request: CompletionRequest): Promise<string>;
}

/** Listing models backs a form control: fail fast instead of the completion timeout. */
export const LIST_MODELS_TIMEOUT_MS = 10_000;

/**
 * The answer of a completion, or an error when there is none to trust: `problem` names why the
 * model stopped early (blocked, refused, `truncated` at the token limit), if it did.
 */
export function completionText(text: string, problem: string | null | undefined): string {
  if (problem === 'truncated')
    throw new Error('The model’s answer was cut off at its output token limit');
  if (problem) throw new Error(`The model stopped without an answer (${problem})`);
  if (!text.trim()) throw new Error('The model returned an empty answer');
  return text;
}
