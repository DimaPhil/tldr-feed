export interface CliIo {
  env?: Record<string, string | undefined>;
  out?: (line: string) => void;
  err?: (line: string) => void;
  readStdin?: () => Promise<string>;
  fetch?: (input: string | URL, init?: RequestInit) => Promise<Response>;
}

export function run(argv: string[], io?: CliIo): Promise<number>;
