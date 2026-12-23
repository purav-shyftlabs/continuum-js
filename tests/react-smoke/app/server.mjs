// Express: the SSE route through pipeToNodeResponse, and the built Vite page.
import express from "express";
import { pipeToNodeResponse } from "shyftlabs-continuum-ts/agent";
import { DIST, respond, warmUp } from "./agent.mjs";

const app = express();
app.post(["/api/stream", "/api/plan"], express.json({ limit: "5mb" }), (req, res) =>
  respond(
    req.path,
    req.body ?? {},
    (events, options) => pipeToNodeResponse(res, events, options),
    () => res.status(404).json({ error: "no such paused run" }),
  ),
);
app.use(express.static(DIST.pathname));
app.get("/chat", (_req, res) => res.sendFile(new URL("index.html", DIST).pathname));
await warmUp();
app.listen(Number(process.env.PORT), "127.0.0.1", () => console.log("listening"));
