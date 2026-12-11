// connectors conformance (spec 04 §3.1 items 13-14) against @shyftlabs/continuum-connectors (04-WP6): the
// describe() dicts that make up the health report, and the mem0 vector_store block, key order included.
import { ObservabilityConfig } from "@shyftlabs/continuum-observability";
import { LangfuseConnector } from "../../../packages/connectors/src/langfuse.js";
import { RedisConnector } from "../../../packages/connectors/src/redis.js";
import { TemporalConnector } from "../../../packages/connectors/src/temporal.js";
import {
  VectorStoreConnector,
  type VectorStoreSettings,
} from "../../../packages/connectors/src/vector-store.js";
import { SessionConfig } from "../../../packages/session/src/index.js"; // from src: exports point at dist
import { TemporalConfig } from "../../../packages/temporal/src/index.js";
import { defineArea } from "./cases.js";

const BUILD: Record<string, (config: never) => { describe(): unknown }> = {
  redis: (c) => new RedisConnector(new SessionConfig(c)),
  vector_store: (c: VectorStoreSettings) => new VectorStoreConnector(c),
  temporal: (c) => new TemporalConnector(new TemporalConfig(c)),
  langfuse: (c) => new LangfuseConnector(new ObservabilityConfig(c)),
};

defineArea("connectors", {
  describe: (i) => BUILD[i.connector]?.(i.config as never).describe(),
  "milvus-mode": (i) => {
    const v = new VectorStoreConnector(i.config);
    return { mode: v.mode, host: v.milvusEffectiveHost() };
  },
  "to-mem0-block": (i) => {
    const prev = process.env.CONTINUUM_ALLOW_INSECURE;
    if (i.allow_insecure) process.env.CONTINUUM_ALLOW_INSECURE = "1";
    else delete process.env.CONTINUUM_ALLOW_INSECURE;
    try {
      return new VectorStoreConnector(i.config).toMem0Block();
    } finally {
      if (prev === undefined) delete process.env.CONTINUUM_ALLOW_INSECURE;
      else process.env.CONTINUUM_ALLOW_INSECURE = prev;
    }
  },
});
