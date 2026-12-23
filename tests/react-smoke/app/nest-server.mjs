// NestJS (Express platform): a controller streams with pipeToNodeResponse on the raw response.
// Plain JS has no decorator syntax, so the Nest decorators are applied by hand.
import "reflect-metadata";
import { Controller, Get, Module, Post, Req, Res } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { pipeToNodeResponse } from "shyftlabs-continuum-ts/agent";
import { DIST, respond, warmUp } from "./agent.mjs";

class ChatController {
  async stream(req, res) {
    await respond(
      req.path,
      req.body ?? {},
      (events, options) => pipeToNodeResponse(res, events, options),
      () => res.status(404).json({ error: "no such paused run" }),
    );
  }
  page(res) {
    res.sendFile(new URL("index.html", DIST).pathname);
  }
}
const proto = ChatController.prototype;
const method = (name) => Object.getOwnPropertyDescriptor(proto, name);
Controller()(ChatController);
Post(["api/stream", "api/plan"])(proto, "stream", method("stream"));
Req()(proto, "stream", 0);
Res()(proto, "stream", 1);
Get("chat")(proto, "page", method("page"));
Res()(proto, "page", 0);

class AppModule {}
Module({ controllers: [ChatController] })(AppModule);

await warmUp();
const app = await NestFactory.create(AppModule, { logger: ["error", "warn"] });
app.useBodyParser("json", { limit: "5mb" });
app.useStaticAssets(DIST.pathname);
await app.listen(Number(process.env.PORT), "127.0.0.1");
console.log("listening");
