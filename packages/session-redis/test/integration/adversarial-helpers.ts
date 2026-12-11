// Helpers shared by the two halves of the ported test_session_adversarial.py suite.
import { getLogger, type OrchestratorLogger } from "@shyftlabs/continuum-core";
import type { ChatMessage } from "@shyftlabs/continuum-session";
import type { Redis } from "ioredis";
import type { RedisSessionProvider } from "../../src/index.js";
import { makeConfig, provider } from "./live.js";

export const msg = (
  content = "test message",
  role: "user" | "assistant" = "user",
): ChatMessage => ({
  role,
  content,
});
export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** The ioredis client under the provider's adapter (Python: `provider._redis`). */
export const raw = (p: RedisSessionProvider): Redis =>
  (p._redis as unknown as { client: Redis }).client;
export const KEY = (sid: string, kind: "messages" | "metadata"): string =>
  `orchestrator:session:${sid}:${kind}`;
export const providerLogger = (): OrchestratorLogger =>
  getLogger("continuum.session.providers.redis");
export const BAD_PORT = 6399;

/** A provider pointed at a closed port (Python: 6399), initialized. */
export async function badPortProvider(): Promise<RedisSessionProvider> {
  const p = await provider(makeConfig({ redis_port: BAD_PORT }));
  p.initialize();
  return p;
}

export function percentile(sorted: number[], q: number): number {
  return sorted[Math.floor(sorted.length * q)] as number;
}
