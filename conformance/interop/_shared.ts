// Shared setup for the TS interop scripts (spec 08 section 4.4): the same Redis config and
// provider construction as _shared.py, through the built packages.
import { SessionConfig } from "@shyftlabs/continuum-session";
import { RedisSessionProvider } from "@shyftlabs/continuum-session-redis";
import { RedisTraceStore } from "@shyftlabs/continuum-trace";

export const HOST = process.env.REDIS_HOST || "localhost";
export const PORT = Number(process.env.REDIS_PORT || "6379");
// The SDK refuses a password-less Redis unless CONTINUUM_ALLOW_INSECURE=1.
export const PASSWORD = process.env.REDIS_PASSWORD ?? null;
export const MANIFEST = "manifest.json";

/** One manifest session: what was written and must read back identically. */
export interface ManifestSession {
  user_id: string;
  conversation_id: string | null;
  hashed: boolean;
  session_id: string;
  messages: Record<string, unknown>[];
}

/** manifest.json, written by py-write.py / ts-write.ts. */
export interface Manifest {
  seed: string;
  session_prefix: string;
  trace_prefix: string;
  secret: string;
  sessions: ManifestSession[];
  traces: Record<string, unknown>[];
}

/** A Redis session provider for `prefix`, keyed with `secret` when one is given. */
export async function sessionProvider(
  prefix: string,
  secret: string | null,
): Promise<RedisSessionProvider> {
  const config = new SessionConfig({
    enabled: true,
    redis_host: HOST,
    redis_port: PORT,
    redis_password: PASSWORD,
    key_prefix: prefix,
    hash_session_ids: secret !== null,
    session_id_secret: secret,
  });
  const provider = new RedisSessionProvider(config, { autoInitialize: false });
  if (!(await provider.aping())) throw new Error(`Redis unreachable: ${provider.lastProbeError}`);
  return provider;
}

export function traceStore(prefix: string): RedisTraceStore {
  return new RedisTraceStore({ host: HOST, port: PORT, password: PASSWORD, prefix });
}
