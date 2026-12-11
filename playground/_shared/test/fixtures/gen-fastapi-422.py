"""Golden 422 bodies from real FastAPI for the playground request models (gateway-local-shop web.py,
headroom desk web.py). Regenerate:
  PYTHONDONTWRITEBYTECODE=1 .cache/py/bin/python playground/_shared/test/fixtures/gen-fastapi-422.py
"""

import itertools
import json
import pathlib
import random

from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import BaseModel


class ChatRequest(BaseModel):  # gateway-local-shop
    message: str
    user_id: str
    conversation_id: str


class DeskChat(BaseModel):  # headroom desk ChatRequest
    message: str
    stream: bool = False


class SidecarToggle(BaseModel):
    dead: bool


app = FastAPI()


@app.post("/shop")
def shop(req: ChatRequest):
    return {"ok": True}


@app.post("/desk")
def desk(req: DeskChat):
    return {"ok": True}


@app.post("/toggle")
def toggle(req: SidecarToggle):
    return {"ok": True}


@app.get("/list")
def memory_list(user_id: str):
    return {"ok": True}


rng = random.Random(422)
MISSING = object()


def word():
    return "".join(rng.choice("abcxyz") for _ in range(rng.randint(1, 6)))


# Value classes both validators treat alike (pydantic's lax bool coercions of 0/1 and "true"-like
# strings are left out: zod rejects them; see the shortcut note in fastapi-422.ts).
STR_VALUES = [MISSING, lambda: word(), lambda: rng.randint(2, 999), lambda: None, lambda: [word()],
              lambda: {"k": word()}, lambda: rng.random() + 2, lambda: True]
BOOL_VALUES = [MISSING, lambda: rng.choice([True, False]), lambda: None, lambda: [1],
               lambda: {"k": 1}, lambda: "zz" + word(), lambda: rng.randint(2, 99)]


def bodies(fields):
    for combo in itertools.product(*[v for _, v in fields]):
        body = {}
        for (name, _), gen in zip(fields, combo):
            if gen is not MISSING:
                body[name] = gen()
        yield body


client = TestClient(app)
cases = []
routes = {
    "/shop": [("message", STR_VALUES), ("user_id", STR_VALUES), ("conversation_id", STR_VALUES)],
    "/desk": [("message", STR_VALUES), ("stream", BOOL_VALUES)],
    "/toggle": [("dead", BOOL_VALUES)],
}
for route, fields in routes.items():
    all_bodies = list(bodies(fields))
    for body in rng.sample(all_bodies, min(60, len(all_bodies))) + [[], 7, "x", None]:
        r = client.post(route, json=body)
        cases.append({"route": route, "target": "json", "input": body, "status": r.status_code,
                      "response": r.json()})
for q in [{}, {"user_id": word()}, {"other": word()}]:
    r = client.get("/list", params=q)
    cases.append({"route": "/list", "target": "query", "input": q, "status": r.status_code,
                  "response": r.json()})

out = pathlib.Path(__file__).with_name("fastapi-422.json")
out.write_text(json.dumps(cases, indent=1, sort_keys=True) + "\n")
print(len(cases), "cases")
