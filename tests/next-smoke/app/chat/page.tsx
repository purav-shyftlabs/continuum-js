"use client";
// Builds the useAgent hook into a client page: the bundle must resolve shyftlabs-continuum-ts/react.
// run.ts drives it in a browser: ?api=/api/stream-edge points it at the edge route.
import { useState } from "react";
import { useAgent } from "shyftlabs-continuum-ts/react";

export default function Chat() {
  const [api] = useState(() =>
    typeof window === "undefined"
      ? "/api/stream"
      : (new URLSearchParams(window.location.search).get("api") ?? "/api/stream"),
  );
  const [input, setInput] = useState("hi");
  const { content, status, error, send, stop } = useAgent({ api });
  return (
    <main>
      <input id="input" value={input} onChange={(e) => setInput(e.target.value)} />
      <button id="send" type="button" onClick={() => send(input)}>
        send
      </button>
      <button id="stop" type="button" onClick={stop}>
        stop
      </button>
      <p id="status" data-status={status}>
        {status}
      </p>
      <p id="content">{content}</p>
      {error && <p id="error">{error.message}</p>}
    </main>
  );
}
