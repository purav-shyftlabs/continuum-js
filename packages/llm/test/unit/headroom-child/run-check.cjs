// Shared body of the CJS and ESM children: a local Headroom sidecar stub (compress issues `hash`,
// retrieve returns "original-<hash>"), Headroom on in endpoint mode, then one LLMClient.chat inside a
// run the headroom package's `useRunCompressorIfEnabled` scoped. Prints the run compressor's view.

const http = require("node:http");

exports.runCheck = async (hash, load) => {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
    });
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url.startsWith("/v1/compress")) {
        const { messages } = JSON.parse(body);
        res.end(
          JSON.stringify({
            messages,
            tokens_before: 10,
            tokens_after: 7,
            tokens_saved: 3,
            compression_ratio: 0.7,
            ccr_hashes: [hash],
          }),
        );
      } else if (req.url.startsWith("/v1/retrieve/")) {
        res.end(JSON.stringify({ original_content: `original-${req.url.split("/").pop()}` }));
      } else {
        res.statusCode = 404;
        res.end("{}");
      }
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  Object.assign(process.env, {
    HEADROOM_ENABLED: "true",
    HEADROOM_MODE: "endpoint",
    HEADROOM_API_BASE: `http://127.0.0.1:${server.address().port}`,
    LOG_LEVEL: "ERROR",
  });
  const { headroom, llm } = await load();
  // A provider for "stub/" models answering at once, so LLMClient.chat runs its normal path.
  llm.registerProvider("stub/", () => ({
    acomplete: async () => llm.LLMResponse.parse({ model: "stub/m", content: "ok" }),
    astream: async function* () {},
  }));
  const client = new llm.LLMClient();
  const config = new llm.LLMConfig({ model: "stub/m" });
  const out = await headroom.useRunCompressorIfEnabled(async () => {
    const run = headroom.getHeadroomCompressor();
    const resp = await client.chat([{ role: "user", content: "hello" }], { config });
    return {
      answered: resp.content === "ok",
      calls: run.runTotals.calls,
      issued: [...run.issuedHashes],
      retrieved: await run.resolveRetrieve(hash),
      forged: await run.resolveRetrieve(`${hash}0`),
    };
  });
  console.log(JSON.stringify(out));
  server.close();
};
