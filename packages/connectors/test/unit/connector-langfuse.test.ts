// Ported from tests/unit/test_connector_langfuse.py @ continuum 2.1.0 (fa2f7de)
// auth_check is a direct `GET {host}/api/public/projects` (spec 04 §2), so the fake `langfuse`
// module becomes a fake fetch: auth success = 2xx with projects, failure = 401, unreachable = throws.
import {
  ObservabilityConfig,
  type ObservabilityConfigInput,
} from "@shyftlabs/continuum-observability";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionMode } from "../../src/base.js";
import { LangfuseConnector } from "../../src/langfuse.js";
import {
  listConnectors,
  registerDefaultConnectors,
  unregisterConnector,
} from "../../src/registry.js";

const cfg = (kw: ObservabilityConfigInput = {}): ObservabilityConfig =>
  new ObservabilityConfig({ enabled: true, public_key: "pk", secret_key: "sk", ...kw });
const remote = fc.domain().filter((h) => !/localhost|127\.0\.0\.1|^langfuse/.test(h));

function fakeFetch(outcome: "ok" | "denied" | "unreachable") {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    if (outcome === "unreachable") throw new TypeError("fetch failed");
    if (outcome === "denied") return new Response("{}", { status: 401 });
    return Response.json({ data: [{ id: "p1" }] });
  });
}

describe("TestModeInference", () => {
  it("test_localhost_is_local_docker", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(
          "http://localhost:3000",
          "http://127.0.0.1",
          "http://LANGFUSE:3000",
          "https://LocalHost",
        ),
        (host) => {
          expect(new LangfuseConnector(cfg({ host })).mode).toBe(ConnectionMode.LOCAL_DOCKER);
        },
      ),
    );
  });

  it("test_remote_host_is_cloud", () => {
    fc.assert(
      fc.property(remote, (h) => {
        expect(new LangfuseConnector(cfg({ host: `https://${h}` })).mode).toBe(
          ConnectionMode.CLOUD,
        );
      }),
      { numRuns: 20 },
    );
  });

  it("test_disabled_is_disabled", () => {
    const c = new LangfuseConnector(cfg({ enabled: false, host: "http://localhost:3000" }));
    expect(c.mode).toBe(ConnectionMode.DISABLED);
  });
});

describe("TestConfigured", () => {
  it("test_configured_with_both_keys", () => {
    expect(new LangfuseConnector(cfg()).isConfigured()).toBe(true);
  });

  it("test_unconfigured_without_keys", () => {
    for (const [public_key, secret_key] of [
      [null, null],
      ["pk", null],
      [null, "sk"],
      ["", "sk"],
    ]) {
      expect(new LangfuseConnector(cfg({ public_key, secret_key })).isConfigured()).toBe(false);
    }
  });
});

describe("TestDescribeMasksSecrets", () => {
  it("test_keys_masked", () => {
    const secret = fc.stringMatching(/^[A-Za-z0-9-]{5,32}$/);
    fc.assert(
      fc.property(secret, secret, (pk, sk) => {
        const d = new LangfuseConnector(
          cfg({ public_key: pk, secret_key: sk, host: "http://localhost:3000" }),
        ).describe();
        expect(d.name).toBe("langfuse");
        expect(d.host).toBe("http://localhost:3000");
        expect(d.public_key).toBe(`****${pk.slice(-4)}`);
        expect(d.secret_key).toBe(`****${sk.slice(-4)}`);
        expect(JSON.stringify(d)).not.toContain(pk);
        expect(JSON.stringify(d)).not.toContain(sk);
      }),
      { numRuns: 30 },
    );
  });
});

describe("TestApingIsQuiet", () => {
  it("test_aping_true_on_auth_success", async () => {
    const spy = fakeFetch("ok");
    const c = new LangfuseConnector(
      cfg({ host: "http://localhost:3000/", public_key: "pk-é", secret_key: "sk" }),
    );
    expect(await c.aping()).toBe(true);
    const [url, init] = spy.mock.calls[0] ?? [];
    expect(url).toBe("http://localhost:3000/api/public/projects");
    const auth = (init?.headers as Record<string, string> | undefined)?.Authorization ?? "";
    expect(Buffer.from(auth.replace("Basic ", ""), "base64").toString("utf8")).toBe("pk-é:sk");
  });

  it("test_aping_false_on_auth_failure", async () => {
    fakeFetch("denied");
    expect(await new LangfuseConnector(cfg({ host: "http://localhost:3000" })).aping()).toBe(false);
  });

  it("test_aping_false_and_quiet_when_unreachable", async () => {
    fakeFetch("unreachable");
    expect(await new LangfuseConnector(cfg({ host: "http://localhost:3000" })).aping()).toBe(false);
  });
});

describe("TestRegisteredAsDefault", () => {
  const clean = (): void => {
    for (const n of listConnectors()) unregisterConnector(n);
  };
  afterEach(clean);

  it("test_langfuse_in_default_connectors", () => {
    clean();
    registerDefaultConnectors();
    expect(listConnectors()).toContain("langfuse");
  });
});
