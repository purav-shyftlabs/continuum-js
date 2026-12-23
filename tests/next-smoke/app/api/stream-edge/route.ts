// The SSE route on the edge runtime: toResponse must not pull in Node-only modules.
// The subpath entries do not start the container: import the runtime and a provider first.
import "shyftlabs-continuum-ts/runtime";
import "shyftlabs-continuum-ts/llm-openai/register";
import { AgentRunner, BaseAgent, toResponse } from "shyftlabs-continuum-ts/agent";

export const runtime = "edge";
export const dynamic = "force-dynamic";
export async function POST(req: Request) {
  const { input } = (await req.json()) as { input: string };
  const agent = new BaseAgent({
    name: "assistant",
    instructions: "Be brief.",
    model: "gpt-4o-mini",
  });
  return toResponse(new AgentRunner().runStream(agent, input), { signal: req.signal });
}
