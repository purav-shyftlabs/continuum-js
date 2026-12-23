// A plain React (Vite) page over an Express server: text, an image part, stop, errors and an
// approval pause driven through useAgent. run.ts builds it and drives it in headless Chromium.
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { partialObjects, readAgentStream, useAgent } from "shyftlabs-continuum-ts/react";
import { z } from "zod";

const Plan = z.object({ intent: z.string(), steps: z.array(z.string()) });

// A 1x1 transparent PNG.
const PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

// ?session=&user=&agent= are sent with every request (session history, memory checks).
const params = new URLSearchParams(window.location.search);
const body = Object.fromEntries(
  ["session", "user", "agent"].flatMap((k) => (params.has(k) ? [[k, params.get(k)]] : [])),
);

function Chat() {
  const [input, setInput] = useState("hi");
  const [plan, setPlan] = useState<{ final: string; partials: number } | null>(null);
  const { content, status, error, events, interruptions, send, resume, stop } = useAgent({
    api: "/api/stream",
    body,
  });
  const names = (type: string, key: string) =>
    events
      .filter((e) => e.type === type)
      .map((e) => String(e.data[key]))
      .join(",");
  const streamPlan = async () => {
    const response = await fetch("/api/plan", { method: "POST", body: "{}" });
    let partials = 0;
    for await (const update of partialObjects(readAgentStream(response), Plan)) {
      if (update.done) setPlan({ final: JSON.stringify(update.object), partials });
      else partials++;
    }
  };
  const approveAll = () =>
    resume(Object.fromEntries(interruptions.map((p) => [p.id, { approved: true }])));
  return (
    <main>
      <input id="input" value={input} onChange={(e) => setInput(e.target.value)} />
      <button id="send" type="button" onClick={() => send(input)}>
        send
      </button>
      <button
        id="image"
        type="button"
        onClick={() =>
          send([
            { type: "text", text: "what is this?" },
            { type: "image", data: PIXEL, media_type: "image/png" },
          ])
        }
      >
        image
      </button>
      <button id="plan" type="button" onClick={streamPlan}>
        plan
      </button>
      <button id="stop" type="button" onClick={stop}>
        stop
      </button>
      <p id="status" data-status={status}>
        {status}
      </p>
      <p id="content">{content}</p>
      <p id="tools">{names("tool_call_end", "tool_name")}</p>
      <p id="handoffs">{names("handoff_end", "target")}</p>
      {plan && (
        <p id="plan-final" data-partials={plan.partials}>
          {plan.final}
        </p>
      )}
      {interruptions.length > 0 && (
        <p id="pending">{interruptions.map((p) => p.tool_name).join(", ")}</p>
      )}
      {status === "paused" && (
        <button id="approve" type="button" onClick={approveAll}>
          approve
        </button>
      )}
      {error && <p id="error">{error.message}</p>}
    </main>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(<Chat />);
