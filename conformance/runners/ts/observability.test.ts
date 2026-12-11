// observability conformance: the cases in fixtures/observability against @shyftlabs/continuum-observability.
import { AccessPolicy, PolicyStore, settings, useActivePolicy } from "@shyftlabs/continuum-core";
import {
  ObservabilityConfig,
  redactForTelemetry,
  toLangfuseUsage,
} from "@shyftlabs/continuum-observability";
import { defineArea } from "./cases.js";

interface PolicyInput {
  name: string;
  subjects: string[];
  resources: string[];
  effect: string;
  denial_message: string;
}

const camel = (k: string) => k.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());

defineArea("observability", {
  "redact-for-telemetry": (i) => {
    let store: PolicyStore | null = null;
    const checked: unknown[] = [];
    if (i.policies !== null) {
      const s = new PolicyStore({ defaultEffect: i.default_effect });
      for (const p of i.policies as PolicyInput[]) {
        s.addPolicy(new AccessPolicy({ ...p, denialMessage: p.denial_message }));
      }
      const real = s.check.bind(s);
      s.check = (subject, resource) => {
        checked.push([subject, resource]);
        return real(subject, resource);
      };
      store = s;
    }
    const labels = i.labels === null ? null : new Set<string>(i.labels);
    const maskSecrets = i.mask_secrets ?? undefined;
    const result = i.ambient
      ? useActivePolicy(
          store as PolicyStore,
          i.subject || "agent",
          { data_labels: new Set(i.ambient_labels) },
          () => redactForTelemetry(i.data, { labels, maskSecrets }),
        )
      : redactForTelemetry(i.data, { policyStore: store, subject: i.subject, labels, maskSecrets });
    return { result, checked };
  },
  config: (i) => {
    const saved = { ...settings };
    Object.assign(
      settings,
      Object.fromEntries(Object.entries(i.settings).map(([k, v]) => [camel(k), v])),
    );
    try {
      const c = new ObservabilityConfig(i.fields); // pydantic ValidationError -> ZodError
      const { baseUrl, flushInterval, flushAt, debug, publicKey, secretKey, release } =
        c.toLangfuseKwargs();
      return {
        is_configured: c.isConfigured(),
        provider_config: Object.fromEntries(
          ["langfuse", "vertex", "x"].map((p) => [p, c.getProviderConfig(p)]),
        ),
        // Back to the Python kwarg names (TS returns the langfuse npm option names, ms interval).
        langfuse_kwargs: {
          host: baseUrl,
          flush_interval: flushInterval / 1000,
          flush_at: flushAt,
          debug,
          ...(publicKey === undefined ? {} : { public_key: publicKey }),
          ...(secretKey === undefined ? {} : { secret_key: secretKey }),
          ...(release === undefined ? {} : { release }),
        },
        to_dict: c.toDict(),
      };
    } finally {
      Object.assign(settings, saved);
    }
  },
  usage: (i) =>
    Object.fromEntries(Object.entries(toLangfuseUsage({ ...i })).filter(([, v]) => v != null)),
});
