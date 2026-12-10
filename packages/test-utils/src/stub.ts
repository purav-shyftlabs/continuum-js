/** Typed partial stub in place of MagicMock: only the members a test sets exist. */
export const stub = <T>(partial: Partial<T>): T => partial as unknown as T;
