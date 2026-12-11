// Ported from tests/unit/test_connector_temporal.py @ continuum 2.1.0 (fa2f7de)
// `Client.connect(host, **kw)` maps to `Connection.connect({address, tls, apiKey})` + `new Client`.
// TestTemporalClientDelegates (TemporalClient uses the connector) ports with 07-WP6.
import { TemporalConfig, TemporalConnectionError } from "@shyftlabs/continuum-temporal";
import fc from "fast-check";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectionMode } from "../../src/base.js";
import { TemporalConnector } from "../../src/temporal.js";

const sdk = vi.hoisted(() => ({
  connect: vi.fn<(opts: Record<string, unknown>) => Promise<unknown>>(),
  clients: [] as Record<string, unknown>[],
}));
vi.mock("@temporalio/client", () => ({
  Connection: { connect: sdk.connect },
  Client: class {
    constructor(readonly opts: Record<string, unknown>) {
      sdk.clients.push(opts);
    }
  },
}));
beforeEach(() => {
  sdk.connect.mockReset();
  sdk.clients.length = 0;
});

const make = (fields: ConstructorParameters<typeof TemporalConfig>[0]): TemporalConnector =>
  new TemporalConnector(new TemporalConfig(fields));
const port = fc.integer({ min: 1, max: 65535 });
const remoteHost = fc.domain().filter((h) => !TemporalConnector.LOCAL_HOSTS.has(h));
const key = fc.stringMatching(/^[A-Za-z0-9]{5,24}$/);

describe("TestModeInference", () => {
  it("test_localhost_is_local_docker", () => {
    fc.assert(
      fc.property(fc.constantFrom(...TemporalConnector.LOCAL_HOSTS), port, (h, p) => {
        // host.split(":", 1)[0]: "::1:7233" yields "" (not local), as in Python.
        const expected = h === "::1" ? ConnectionMode.CUSTOM : ConnectionMode.LOCAL_DOCKER;
        expect(make({ enabled: true, host: `${h}:${p}` }).mode).toBe(expected);
      }),
      { numRuns: 20 },
    );
  });

  it("test_tls_is_cloud", () => {
    fc.assert(
      fc.property(fc.oneof(remoteHost, fc.constant("localhost")), port, (h, p) => {
        expect(make({ enabled: true, host: `${h}:${p}`, tls: true }).mode).toBe(
          ConnectionMode.CLOUD,
        );
      }),
      { numRuns: 20 },
    );
  });

  it("test_api_key_is_cloud", () => {
    fc.assert(
      fc.property(fc.oneof(remoteHost, fc.constant("localhost")), key, (h, k) => {
        expect(make({ enabled: true, host: `${h}:7233`, api_key: k }).mode).toBe(
          ConnectionMode.CLOUD,
        );
      }),
      { numRuns: 20 },
    );
  });

  it("test_remote_plain_is_custom", () => {
    fc.assert(
      fc.property(fc.oneof(remoteHost, fc.ipV4()), port, (h, p) => {
        expect(make({ enabled: true, host: `${h}:${p}` }).mode).toBe(ConnectionMode.CUSTOM);
      }),
      { numRuns: 20 },
    );
  });

  it("test_disabled_is_disabled", () => {
    expect(make({ enabled: false, host: "localhost:7233" }).mode).toBe(ConnectionMode.DISABLED);
    expect(make({ enabled: false, host: "x:1", tls: true, api_key: "k" }).mode).toBe(
      ConnectionMode.DISABLED,
    );
  });
});

describe("TestConfigured", () => {
  it("test_configured_when_host_present", () => {
    expect(make({ enabled: true, host: "localhost:7233" }).isConfigured()).toBe(true);
  });

  it("test_unconfigured_when_host_empty", () => {
    expect(make({ enabled: true, host: "" }).isConfigured()).toBe(false);
  });
});

describe("TestConnect", () => {
  it("test_connect_passes_tls_and_api_key", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        fc.option(key, { nil: null }),
        key,
        async (tls, apiKey, ns) => {
          sdk.connect.mockReset();
          sdk.clients.length = 0;
          const connection = { id: Symbol("connection") };
          sdk.connect.mockResolvedValue(connection);
          const c = make({
            enabled: true,
            host: "ns.tmprl.cloud:7233",
            namespace: ns,
            api_key: apiKey,
            tls,
          });
          const client = await c.connect();
          expect(sdk.connect).toHaveBeenCalledWith({
            address: "ns.tmprl.cloud:7233",
            tls: tls ? true : undefined,
            apiKey: apiKey ?? undefined,
          });
          expect(sdk.clients).toEqual([{ connection, namespace: ns }]);
          expect((client as unknown as { opts: unknown }).opts).toBe(sdk.clients[0]);
        },
      ),
      { numRuns: 20 },
    );
    // Explicit host/namespace arguments win over the config.
    sdk.connect.mockResolvedValue({});
    await make({ enabled: true, host: "a:1", namespace: "n1" }).connect("b:2", "n2");
    expect(sdk.connect).toHaveBeenLastCalledWith({
      address: "b:2",
      tls: undefined,
      apiKey: undefined,
    });
    expect(sdk.clients.at(-1)?.namespace).toBe("n2");
  });

  it("test_connect_wraps_errors", async () => {
    sdk.connect.mockRejectedValue(new Error("boom"));
    const c = make({ enabled: true, host: "localhost:7233" });
    const err = await c.connect().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TemporalConnectionError);
    expect((err as TemporalConnectionError).message).toBe(
      "Failed to connect to Temporal at localhost:7233: boom",
    );
    expect((err as TemporalConnectionError).context).toMatchObject({
      host: "localhost:7233",
      namespace: "default",
    });
  });
});

describe("TestApingIsQuiet", () => {
  it("test_aping_true_on_connect", async () => {
    sdk.connect.mockResolvedValue({});
    expect(await make({ enabled: true, host: "localhost:7233" }).aping()).toBe(true);
  });

  it("test_aping_false_when_unreachable", async () => {
    sdk.connect.mockRejectedValue(new Error("down"));
    expect(await make({ enabled: true, host: "localhost:7233" }).aping()).toBe(false); // never throws
  });
});

describe("TestDescribeMasksSecrets", () => {
  it("test_api_key_masked", () => {
    fc.assert(
      fc.property(key, (k) => {
        const d = make({ enabled: true, host: "ns.tmprl.cloud:7233", api_key: k }).describe();
        expect(d.name).toBe("temporal");
        expect(d.host).toBe("ns.tmprl.cloud:7233");
        expect(d.api_key).toBe(`****${k.slice(-4)}`);
        expect(JSON.stringify(d)).not.toContain(k);
      }),
      { numRuns: 30 },
    );
  });
});
