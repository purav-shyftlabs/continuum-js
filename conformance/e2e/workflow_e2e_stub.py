"""The scripted OpenAI-shaped stub behind workflow_e2e.py (no API key here, so cassettes are synthetic).

Every reply is a pure function of the scenario seed and the request body: identical requests get
identical answers, so concurrent branches (Parallel, Scatter, Debate) record order-independent
cassettes. Orchestrator prompts (plan, replan, route, split, critique, completion check, supervisor
score) get replies in the format each workflow parses; sub-agents get generated text.
"""

from __future__ import annotations

import hashlib
import json
import random
import re
from typing import Any

WORDS = ["alpha", "beta", "gamma", "café", "naïve", "日本", "🙂", "42", "hello", "x", 'q"uote', "back\\slash"]


def text(r: random.Random, lo: int = 2, hi: int = 9) -> str:
    return " ".join(r.choice(WORDS) for _ in range(r.randint(lo, hi)))


def _plan(r: random.Random, names: list[str]) -> str:
    steps = []
    for k in range(r.randint(1, 3)):
        step: dict[str, Any] = {"step_id": str(k + 1), "instruction": text(r, 1, 4)}
        if names:
            step["agent_name"] = r.choice(names)
        steps.append(step)
    body = json.dumps({"steps": steps}, ensure_ascii=r.random() < 0.5)
    # the planner takes a fenced block, or the first balanced {...} inside prose
    return r.choice([body, f"```json\n{body}\n```", f"Here is the plan: {body} done."])


def _listed(prompt: str, header: str) -> list[str]:
    """Agent names of a `- name: description` list following `header`."""
    tail = prompt.split(header, 1)[1] if header in prompt else ""
    names = []
    for line in tail.split("\n")[1:]:
        if not line.startswith("- "):
            break
        names.append(line[2:].split(":", 1)[0])
    return names


def reply_text(seed: str, body: dict[str, Any]) -> str:
    msgs = body.get("messages") or []
    user = str(msgs[-1].get("content", "")) if msgs else ""
    r = random.Random(hashlib.sha256((seed + json.dumps(body, sort_keys=True)).encode()).hexdigest())
    if user.startswith("You are a planning agent."):
        return _plan(r, _listed(user, "Available agents:"))
    if "Does the remaining plan still make sense" in user:
        names = re.findall(r"Available agents: (.*)\n", user)
        pool = names[0].split(", ") if names else []
        return "CONTINUE" if r.random() < 0.5 else _plan(r, pool)
    if user.startswith("Analyze this user request and determine which agent"):
        names = _listed(user, "Available agents:")
        return r.choice([*names, "none", f"maybe {names[0]} or none"])
    m = re.search(r"Return ONLY a JSON array of (\d+) strings", user)
    if m:
        return json.dumps([text(r, 1, 4) for _ in range(int(m.group(1)))], ensure_ascii=False)
    if user.endswith("Respond with exactly 'COMPLETE' or 'CONTINUE':"):
        return r.choice(["COMPLETE", "**COMPLETE**", "CONTINUE", "INCOMPLETE"])
    if "SCORE: <number>" in user:
        return f"SCORE: {r.choice(['0.2', '0.55', '0.8', '0.95', '1'])}\nFEEDBACK: {text(r, 1, 4)}"
    if "Reply ONLY 'PASS'" in user:
        return r.choice(["PASS", "**PASS**", f"NEEDS IMPROVEMENT: {text(r, 1, 4)}", f"> NEEDS IMPROVEMENT: {text(r)}"])
    return text(r)


def openai_reply(seed: str, request: Any) -> tuple[int, dict[str, str], bytes]:
    """A non-streaming chat.completion carrying `reply_text` (shape as agent_e2e_fakes)."""
    body = json.loads(request.content)
    content = reply_text(seed, body)
    digest = hashlib.sha256(content.encode()).hexdigest()[:8]
    out = {
        "id": f"chatcmpl-wf{digest}",
        "object": "chat.completion",
        "created": 1765000000,
        "model": body["model"],
        "choices": [{"index": 0, "message": {"role": "assistant", "content": content, "refusal": None},
                     "logprobs": None, "finish_reason": "stop"}],
        "usage": {"prompt_tokens": 10 + len(content) % 7, "completion_tokens": 5, "total_tokens": 15 + len(content) % 7},
    }
    return 200, {"content-type": "application/json"}, json.dumps(out).encode()
