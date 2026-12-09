/** Runtime assertion for invariants that must always hold; narrows types for callers. */
export function invariant(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Invariant violated: ${message}`);
}

/** Compile-time and runtime exhaustiveness check for discriminated unions. */
export function assertNever(value: never, message = `Unexpected value: ${String(value)}`): never {
  throw new Error(message);
}
