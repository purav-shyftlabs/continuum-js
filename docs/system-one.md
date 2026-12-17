# System One Module

A **System One classifier** answers typed questions about a state with a
probability per outcome: fast, cheap judgement, in Kahneman's sense, next to
the slow reasoning of an LLM. Continuum uses one, where you opt in, for four
decisions an LLM call makes today:

| Seam | Question asked | Turn it on with |
|---|---|---|
| `RouterAgent` | which route fits this request (or none)? | `new RouterConfig({ routingStrategy: "system_one_classifier" })` |
| `LoopAgent` | is the task complete? | `new TerminationConfig({ type: TerminationType.SYSTEM_ONE_CLASSIFIER })` |
| `ReflectionAgent`, `SupervisedSequentialAgent` | does this draft fully answer the request? | `verdictMode: "system_one_classifier"` |
| tool approval | would this tool call be risky? | `approvalHandler: systemOneApprovalHandler(...)` |

**Nothing is on by default.** Configuring a backend enables no seam; each seam
opts in on its own, and with its switch off it behaves exactly as before.
`SYSTEM_ONE_DISABLED=true` sends every opted-in seam back to that behaviour
without a code change.

What this module gives you:
- `classify()`: one call for every backend: kill switch, egress policy check,
  validation and normalisation
- three question types and their answers, each answer carrying the backend's
  own `confidence`
- three built-in backends (Jev direct, Jev through OpenRouter, local NLI), and
  a registration API plus a plugin loader for third-party ones
- `defineSystemOneContract`: the test suite a backend must pass

> **Laya is not part of the TS port.** Python ships two more backends, `laya:`
> (Convai's open-weight Laya) and `laya-mlx:` (Laya on Apple Silicon MLX). Both
> are out of scope for the TypeScript port by owner decision: the prefixes are
> reserved, and a `laya:` or `laya-mlx:` spec raises
> `SystemOneNotConfiguredError` ("not ported yet"), which each seam treats as a
> backend failure (§5). Use `jev:`, `openrouter:` or `local:`, or keep a Python
> worker for Laya. The Laya rows below are kept only where they explain
> Python behaviour you may meet in mixed deployments.

Install:

```bash
pnpm add shyftlabs-continuum-ts
pnpm add @huggingface/transformers   # only for the local: backend
```

---

## 1 · Getting started

Three steps: pick a backend, put two lines in `.env`, and switch System One on
in code where you want it.

### 1.1 · Pick a backend

| You want | `SYSTEM_ONE_BACKEND` | Install |
|---|---|---|
| Jev, hosted (best results in our tests) | `openrouter:typesafe/jev-1.13`, or `jev:jev-latest` direct from TypeSafe | nothing extra (uses `fetch`) |
| everything on your own machine | `local:cross-encoder/nli-deberta-v3-small` | `pnpm add @huggingface/transformers` |
| Laya, local or Apple Silicon | not available in TS (see above) | — |

### 1.2 · Set it in `.env`

One required line, plus the key for that backend, and only that one.
Everything else is optional. The variables are the same as in Python.

```bash
# Required: the backend. Setting it switches nothing on by itself.
SYSTEM_ONE_BACKEND=openrouter:typesafe/jev-1.13

# The key for that backend:
OPENROUTER_API_KEY=sk-or-...          # openrouter:...
# TYPESAFE_API_KEY=...                # jev:...
# local: needs no key

# Optional:
# SYSTEM_ONE_TIMEOUT_SECONDS=10       # per backend call
# SYSTEM_ONE_DISABLED=true            # kill switch: seams go back to the LLM / a person
# OPENROUTER_BASE_URL=...             # only to override the endpoint
# TYPESAFE_BASE_URL=...               # only to override the endpoint
```

### 1.3 · Switch it on in code

Each seam opts in on its own; turn on only the ones you want. The backend comes
from `SYSTEM_ONE_BACKEND` unless a seam names its own.

```ts
import {
  AgentConfig,
  type BaseAgent,
  LoopAgent,
  ReflectionConfig,
  Route,
  RouterAgent,
  RouterConfig,
  TerminationConfig,
  TerminationType,
  type ToolApprovalHandler,
} from "shyftlabs-continuum-ts/agent";
import { systemOneApprovalHandler } from "shyftlabs-continuum-ts/agent/system-one-approval";
import { SupervisedConfig } from "shyftlabs-continuum-ts/agent/workflow";

declare const writer: BaseAgent;
declare const yourReviewer: ToolApprovalHandler;

// Router: the classifier picks the route. Below the floor, the request goes to the fallback,
// so make the fallback an agent that asks the user what they meant.
const router = new RouterAgent({
  name: "triage",
  routes: [
    new Route({ agentName: "billing-agent", description: "payments, invoices and refunds" }),
    new Route({ agentName: "technical-agent", description: "software errors, bugs and outages" }),
  ],
  fallbackAgentName: "clarify-agent",
  routerConfig: new RouterConfig({
    routingStrategy: "system_one_classifier",
    systemOneMinConfidence: 0.5, // optional; measured for Jev
  }),
});

// Loop: stop when P(complete) >= 0.5
const loop = new LoopAgent({
  name: "refine",
  agent: writer,
  termination: new TerminationConfig({
    type: TerminationType.SYSTEM_ONE_CLASSIFIER,
    maxIterations: 5,
  }),
});

// Reflection / supervised: a confident pass skips the critic or supervisor call
new ReflectionConfig({ verdictMode: "system_one_classifier" });
new SupervisedConfig({ verdictMode: "system_one_classifier" });

// Tool approval: clearly low-risk calls to listed tools are approved; everything else asks a person
new AgentConfig({
  toolApproval: ["get_*", "send_*"],
  approvalHandler: systemOneApprovalHandler({
    autoApproveTools: ["get_*"],
    escalateTo: yourReviewer,
  }),
});
```

### 1.4 · Is it working?

| You see | It means |
|---|---|
| One log line per decision with `decided_by=system_one`, e.g. `Router 'triage' decided_by=system_one backend=openrouter route=billing-agent p=0.990 confidence=0.990`, `Loop termination decided_by=system_one … p_complete=0.920 threshold=0.5 -> stop`, `Tool 'get_balance' auto-approved by system_one:… (P(risky)=0.040 < 0.1)` | Working |
| `SystemOneNotConfiguredError` thrown when the agent is built | No backend: set `SYSTEM_ONE_BACKEND` |
| The agent builds, but every decision logs a `WARNING` such as `System One routing failed … (SystemOneNotConfiguredError)` | The backend cannot be built: usually its key or its optional peer is missing, or it is a `laya:` spec. Each seam falls back (§5) |
| A `WARNING` naming `SystemOneTimeoutError` or `SystemOneBackendError` | The backend is slow or down; each seam falls back the same way |
| A log line naming `SYSTEM_ONE_DISABLED`, e.g. `Loop termination decided_by=legacy (SYSTEM_ONE_DISABLED)` | The kill switch is on. Tool approval logs nothing extra: every gated call simply goes to the person |

The log lines are the same strings as Python's.

> **Three things that catch newcomers.** (1) `SYSTEM_ONE_BACKEND` alone changes
> nothing: a seam must also be switched on in code. (2) A local backend's first
> call is slow: it loads the model once. (3) Thresholds do not carry over between
> backends: the router floor of 0.5 suits Jev but sent most requests to the
> fallback on Laya in Python, and local NLI reports no confidence at all, so
> with a floor it never routes.

---

## 2 · Backends

A backend is named by a spec, `<prefix>:<model>`.

| Prefix | Backend | Example spec | Runs | Question types | Needs |
|---|---|---|---|---|---|
| `jev:` | TypeSafe's Jev, direct | `jev:jev-latest` | remote | binary, choice, score | `TYPESAFE_API_KEY` |
| `openrouter:` | Jev through OpenRouter's Decisions API | `openrouter:typesafe/jev-1.13` | remote | binary, choice, score | `OPENROUTER_API_KEY` |
| `local:` | an NLI cross-encoder | `local:cross-encoder/nli-deberta-v3-small` | this process | binary, choice | `@huggingface/transformers` |
| `laya:` | Convai's open-weight Laya | — | — | — | not available in TS |
| `laya-mlx:` | Laya on Apple Silicon MLX | — | — | — | not available in TS |

- **Each backend reads only its own key.** A TypeSafe key is never sent to
  OpenRouter, or the reverse. A backend without its key (or a local backend
  without its package) raises `SystemOneNotConfiguredError`, naming what to set,
  when it is first built (at the first decision, not when the agent is built),
  and each seam treats that as a failure (§5).
- **Remote backends retry once** on 408, 429, 500, 502–504, 524 and 529, honouring
  `Retry-After` but never past the call's timeout. Cost and token usage are in
  `provenance.usage`.
- **Local backends load lazily**, once, on the first call.
- **A question type a backend lacks is filled in** by the layer: a score is
  asked as a choice over its levels, a choice as one binary question per label.
  The answer is flagged `filled_in: true`, because a derived distribution may be
  less well calibrated than a native one.

There is deliberately no `llm:` prefix. A general-purpose LLM is not a System
One backend: with a seam's switch off, that seam already uses the LLM.

> **TS difference:** `local:` runs the cross-encoder with transformers.js
> (ONNX weights) instead of sentence-transformers / PyTorch. The default model
> id `cross-encoder/nli-deberta-v3-small` is loaded from its ONNX mirror
> (`Xenova/nli-deberta-v3-small`) and still reported under the Hugging Face id,
> so traces match Python. Another model needs ONNX weights on the Hub. It runs
> on Node, Bun and Deno; on edge runtimes use a remote backend.

### Choosing the backend

Each seam takes its own spec (`systemOneBackend` / `backend`); `null`, the
default, uses the container's backend, which is built from
`SYSTEM_ONE_BACKEND` on first use. `getContainer().setSystemOneClassifier(obj)`
(from `shyftlabs-continuum-ts/runtime`) injects one directly.

**A seam that opts in with no backend fails at construction**, not at its first
decision: `SystemOneNotConfiguredError`. Otherwise you would believe the
classifier was deciding when nothing was.

### Third-party backends

A backend Continuum does not ship can be added in its own package, with no
change to the SDK: once registered, its spec (`mybackend:<model>`) works
anywhere a built-in one does. See §9.

---

## 3 · `classify()`

```ts
import { BinaryQuestion, ChoiceQuestion, classify, ScoreQuestion } from "shyftlabs-continuum-ts/system-one";

const resp = await classify(
  "I was charged twice for my subscription, please refund me.",
  {
    urgent: new BinaryQuestion({
      instructions: "Does this message express urgency?",
      true_criteria: "The sender needs help now.",
      false_criteria: "There is no time pressure.",
    }),
    team: new ChoiceQuestion({
      instructions: "Which team should handle this?",
      labels: { billing: "Payments, invoices, refunds", technical: "Bugs and outages" },
    }),
    frustration: new ScoreQuestion({
      instructions: "How frustrated is the sender?",
      levels: ["Calm.", "Concerned.", "Very frustrated."],
    }),
  },
  { spec: "openrouter:typesafe/jev-1.13" }, // optional; default as in §2
);

resp.binary("urgent").probability;     // P(true), 0..1
resp.choice("team").label;             // the most likely label
resp.choice("team").probabilities;     // { billing: 0.97, technical: 0.03 }
resp.score("frustration").expected;    // expected level index, 0..2
const { backend, model, latency_ms } = resp.provenance;
```

`state` is a string or a JSON-serialisable object; a text-only backend receives
JSON state as JSON text. `classify(state, questions, { classifier, spec })`
uses `classifier` as given, else resolves `spec`, else the default.

> **TS difference:** the question and answer fields keep the Python names
> (`true_criteria`, `filled_in`, `latency_ms`), because they are what the
> backends receive and what traces record.

Between the question and the answer, the layer:

1. **refuses when `SYSTEM_ONE_DISABLED` is set** (`SystemOneDisabledError`), so
   a direct call cannot bypass the switch;
2. **checks egress policy** before any state leaves the process (§6);
3. fills in question types the backend lacks (§2);
4. **validates every distribution** (the right outcome keys, finite,
   non-negative, not all zero) and normalises it.

Whenever no trusted answer exists it throws a `SystemOneError` subclass; it
never guesses. Each seam decides what that means for it (§5).

| Exception | When |
|---|---|
| `SystemOneNotConfiguredError` | no backend, a bad spec, a backend missing its key or package, or a `laya:` / `laya-mlx:` spec |
| `SystemOneDisabledError` | `SYSTEM_ONE_DISABLED` is set |
| `SystemOneAccessDeniedError` | the run's policy denies this backend's resource (§6) |
| `SystemOneTimeoutError` | no answer within `SYSTEM_ONE_TIMEOUT_SECONDS` |
| `SystemOneBackendError` | the backend failed (HTTP error, model error) |
| `SystemOneResponseError` | the answer is missing or malformed |
| `SystemOneCapabilityError` | a question type the backend cannot answer, even filled in |

---

## 4 · Answers and confidence

| Question | Answer | Fields |
|---|---|---|
| `new BinaryQuestion({ instructions, true_criteria, false_criteria })` | `BinaryAnswer` | `probability`, `confidence`, `filled_in` |
| `new ChoiceQuestion({ instructions, labels })` | `ChoiceAnswer` | `label`, `probabilities`, `confidence`, `filled_in` |
| `new ScoreQuestion({ instructions, levels })` | `ScoreAnswer` | `expected`, `probabilities` (by level index), `confidence`, `filled_in` |

**`confidence` is the backend's own, passed through unchanged.** Continuum
computes no confidence of its own. It is `null` when the backend reports none,
and for a filled-in answer, whose per-question figures do not describe the
combined answer.

| Backend | Binary | Choice | Score |
|---|---|---|---|
| Jev (`jev:`, `openrouter:`) | none: Jev reports none for a yes/no | reported | reported |
| Local NLI (`local:`) | none | none | none |

TypeSafe's guidance for Jev: *the answer tells you what; confidence tells you
whether to act.* The router's floor (§5.1) is the one place the SDK acts on it.

**A threshold does not carry over between backends.** Each reports
probabilities and confidence on its own scale. For the same request, "show me
dog toys", Jev's route confidence was 1.00 and (in Python) Laya's 0.03. Set a
threshold for the backend you measured it on.

---

## 5 · The seams

Every seam takes a backend spec of its own, logs each decision with
`decided_by=system_one`, and falls back to its previous behaviour under
`SYSTEM_ONE_DISABLED`:

| Seam | Decides | Default threshold | When the backend fails | `SYSTEM_ONE_DISABLED` |
|---|---|---|---|---|
| router | the top route | none (`systemOneMinConfidence: null`) | no route → `fallbackAgentName` | LLM routing |
| loop | stop at P(complete) ≥ threshold | `systemOneThreshold: 0.5` | the LLM check | the LLM check |
| quality gate | pass at P(pass) ≥ threshold; may only **pass** | `systemOnePassThreshold: 0.9` | the LLM critic / supervisor | the LLM critic / supervisor |
| tool approval | approve at P(risky) < threshold; may only **approve** | `autoApproveBelow: 0.1` | a person | a person |

### 5.1 · `RouterAgent`

```ts
import { RouterConfig } from "shyftlabs-continuum-ts/agent";

new RouterConfig({
  routingStrategy: "system_one_classifier",
  systemOneBackend: null,        // null = SYSTEM_ONE_BACKEND
  systemOneMinConfidence: null,  // e.g. 0.5; null = act on the top route
});
```

The backend answers a choice over the route names plus `"none"`. Nothing is
parsed: the answer is one of the offered labels. Each label is the route's
description as a statement ("This request is about payments, invoices and
refunds."), so an NLI backend, which judges premise and hypothesis only, can
test it.

- `"none"` selects no route, and the request goes to `fallbackAgentName`.
- **With `systemOneMinConfidence` set**, a top route whose confidence is
  below it is not acted on: no route, as for `"none"`. A backend that reports
  no confidence (local NLI) cannot meet a floor, so it always gets no route,
  with a `WARNING`.
- **A failed call** (down, timed out, denied by policy) is also no route. The
  router does not fall back to the LLM: that would put a second, unrequested
  decision-maker behind the one you chose.

Give the router a fallback that asks rather than guesses: below the floor the
request was, by definition, not clear.

### 5.2 · `LoopAgent`

```ts
import { type BaseAgent, LoopAgent, TerminationConfig, TerminationType } from "shyftlabs-continuum-ts/agent";

declare const worker: BaseAgent;

new LoopAgent({
  name: "iterate-until-done",
  agent: worker,
  termination: new TerminationConfig({
    type: TerminationType.SYSTEM_ONE_CLASSIFIER,
    maxIterations: 5,
    systemOneBackend: null,     // null = SYSTEM_ONE_BACKEND
    systemOneThreshold: 0.5,    // stop when P(complete) >= this
  }),
});
```

The state sent is the task and the latest output, so "is this complete?" is
asked about the request, not the output alone. A failed call uses the LLM
check for that iteration.

### 5.3 · `ReflectionAgent` and `SupervisedSequentialAgent`

```ts
import { ReflectionConfig } from "shyftlabs-continuum-ts/agent";
import { SupervisedConfig } from "shyftlabs-continuum-ts/agent/workflow";

new ReflectionConfig({ verdictMode: "system_one_classifier", systemOnePassThreshold: 0.9 });
new SupervisedConfig({ verdictMode: "system_one_classifier", systemOnePassThreshold: 0.9 });
```

A fast path in front of the LLM judge. The backend is asked whether the draft
fully and correctly answers the request. At P(pass) ≥ the threshold the draft
passes with no critic or supervisor call. **Anything else** (a lower score, a
failed call, the kill switch) goes to the LLM judge exactly as without the
classifier. So a fail and its feedback always come from the LLM; the one new
risk is a confident false pass, which the conservative 0.9 default is set
against.

### 5.4 · Tool approval: `systemOneApprovalHandler`

```ts
import { AgentConfig, type ToolApprovalHandler } from "shyftlabs-continuum-ts/agent";
import { systemOneApprovalHandler } from "shyftlabs-continuum-ts/agent/system-one-approval";

declare const humanReviewer: ToolApprovalHandler;

new AgentConfig({
  toolApproval: ["get_*", "transfer_*", "send_*"],
  toolDataLabels: { fetch_url: new Set(["untrusted"]) }, // what rule 1 reads
  approvalHandler: systemOneApprovalHandler({
    autoApproveTools: ["get_*"],          // rule 2: required
    noAutoApproveWithLabels: ["*"],       // rule 1: the default
    escalateTo: humanReviewer,            // everything else
    autoApproveBelow: 0.1,
    backend: null,                        // null = SYSTEM_ONE_BACKEND
  }),
});
```

It plugs into the existing gate ([tools.md §6.6](tools.md#66--tool-approval-human-in-the-loop)) and has three
outcomes: auto-approve, escalate to `escalateTo`, or (with no reviewer) refuse.
A call is auto-approved only if all hold, in this order:

1. **rule 2**: the tool matches `autoApproveTools`;
2. **rule 1**: the run carries no data label matching
   `noAutoApproveWithLabels`;
3. the backend scores P(risky) strictly below `autoApproveBelow`.

Rules 2 and 1 are deterministic and run before anything is sent, so a call they
stop never leaves the process, and text in an email the agent read cannot argue
with them:

- **Rule 2 caps what a fooled classifier can approve**: at most a tool you named.
  It is required.
- **Rule 1 stops auto-approval once the run has read labelled content.** It
  reads the labels you declare (`toolDataLabels`, memory `scopeDataLabels`,
  run-level `dataLabels`); the SDK ships no detector, and an agent that
  declares none is warned once that the rule has nothing to read.

The patterns are matched with the same hand-ported `fnmatch` as Python's tool
approval, so a pattern means the same thing in both SDKs.

The classifier sees the tool name, its arguments, the agent and the run's data
labels, not the conversation. It cannot tell a call the user asked for from
the same call an injected instruction produced; the rules are what cover that.

**It fails closed.** A backend that cannot answer, a policy denial and
`SYSTEM_ONE_DISABLED` all go to the person, or are refused with no person.
Nothing turns "no answer" into "approved". The default threshold is 0.1, not
0.5: on a backend whose scale you have not measured, "approve only when clearly
low" degrades into more prompts for a reviewer, never into a risky call
approved silently.

---

## 6 · Security

**Every call is a policy check.** Before any state is sent, the run's policy
store is asked about the resource

```
system_one:<egress>:<backend>:<model>      e.g. system_one:remote:openrouter:typesafe/jev-1.13
```

the same way an LLM call is checked against `llm:<model>`. `egress` is `remote`
or `local`, so a `phi`-labelled run can be denied every remote backend and
still use a local one:

```ts
import { AccessPolicy } from "shyftlabs-continuum-ts/core";

new AccessPolicy({
  name: "phi-no-remote-system-one",
  subjects: ["phi"],
  resources: ["system_one:remote:*"],
  effect: "deny",
});
```

A denied call throws `SystemOneAccessDeniedError`, which each seam handles as
a failure (§5). With a `PolicyStore.defaultDeny(...)` store, allow the exact
resource of the backend you use, or every call is denied.
`egressResource(classifier)` returns it.

**The kill switch** (`SYSTEM_ONE_DISABLED`) is read live (flipping it needs no
restart) and refuses in `classify()` too.

---

## 7 · Settings

| Variable | Default | Description |
|---|---|---|
| `SYSTEM_ONE_BACKEND` | unset | The default backend spec, e.g. `openrouter:typesafe/jev-1.13`. Enables nothing by itself |
| `SYSTEM_ONE_DISABLED` | `false` | Kill switch: every seam returns to its previous behaviour |
| `SYSTEM_ONE_TIMEOUT_SECONDS` | `10.0` | Per backend call |
| `TYPESAFE_API_KEY` | unset | The `jev:` backend |
| `TYPESAFE_BASE_URL` | `https://api.typesafe.ai` | |
| `OPENROUTER_API_KEY` | unset | The `openrouter:` backend |
| `OPENROUTER_BASE_URL` | `https://openrouter.ai/api` | |
| `CONTINUUM_SYSTEM_ONE_PLUGINS` | unset | TS only: third-party backends for `loadSystemOnePlugins()`, as `prefix=specifier#export,...` (§9.2) |

The `local:` backend needs its optional peer: `pnpm add @huggingface/transformers`.

---

## 8 · Examples

Two playground projects show System One working end to end in the Python
repository, each with a browser UI where you can switch it on and off and watch
every decision. Both read `SYSTEM_ONE_BACKEND` and its key from the
project-root `.env`; without a usable backend their System One controls are
greyed out with the reason. Their TypeScript ports are planned with the rest of
the playground.

| Project | Shows | Turn it on |
|---|---|---|
| [`playground/gateway-multi-agent-shop`](https://github.com/shyftlabs/continuum/tree/v2.1.0/playground/gateway-multi-agent-shop) | The **router, loop, reflection and supervised** seams on a pet shop: each System One mode is the plain workflow with System One switched on, and every reply ends with what System One decided for it: route and confidence, P(complete) per round, P(pass) per draft next to the critic's or supervisor's verdict. | Pick `router-system-one`, `loop-system-one`, `reflection-system-one` or `supervised-system-one` in the mode dropdown. |
| [`playground/data-label-clinic`](https://github.com/shyftlabs/continuum/tree/v2.1.0/playground/data-label-clinic) | **Tool approval** on a clinic agent: a harmless interaction check auto-approved, an email to an outside address sent to a person, and a patient-data run sent to a person without the classifier being asked. Each decision appears in the gate panel. | Tick **System One approval** next to Send. The three ways to watch it work are in [docs/system-one-approval.md](https://github.com/shyftlabs/continuum/blob/v2.1.0/playground/data-label-clinic/docs/system-one-approval.md). |

---

## 9 · Adding a backend

A backend Continuum does not ship, **local** (a model running in your
process) or **remote** (a service you call, like Jev), can live in its own
npm package, with no change to the SDK. Four steps: write a class, register it,
name it in a spec, and run the contract suite against it. The backend only
turns questions into **raw** probabilities; the SDK does the rest: the kill
switch, the policy check, validation and normalisation, and filling in question
types the backend does not answer natively. The steps are the same for both; a
remote backend also has to handle the network (§9.4).

### 9.1 · The class

| Member | What it is |
|---|---|
| `name` | the spec prefix, e.g. `"coinflip"` for `coinflip:<model>` |
| `model` | the model this instance answers with |
| `capabilities` | `new SystemOneCapabilities({ question_types, egress })`: the kinds it answers natively (`"binary"`, `"choice"`, `"score"`), and `"local"` or `"remote"` |
| `classify(state, questions)` | resolves to a `SystemOneRawResult` |

`new SystemOneRawResult({ distributions, raw_confidence, model, usage })`:

- `distributions`: one per question ID: `{ true: p, false: 1 - p }` for a
  binary question, `{ [label]: p }` for a choice, `{ [levelIndex]: p }` for a score;
- `raw_confidence`: the backend's own confidence per question ID, if it has one.
  It becomes the answer's `confidence` (§4); leave it out otherwise;
- `usage`: cost or token counts, shown in `provenance.usage`.

Two rules the contract suite checks:

- **refuse a question type you did not declare** with `SystemOneCapabilityError`.
  The SDK fills in undeclared types before they reach you, so one arriving is a
  bug;
- **every failure is a `SystemOneError` subclass.** The seams fall back only on
  those (§5); any other exception escapes them.

A minimal local backend:

```ts
import {
  BinaryQuestion,
  ChoiceQuestion,
  type Distribution,
  type Question,
  type State,
  SystemOneBackendError,
  SystemOneCapabilities,
  SystemOneCapabilityError,
  type SystemOneClassifier,
  SystemOneRawResult,
} from "shyftlabs-continuum-ts/system-one";

export class CoinFlipClassifier implements SystemOneClassifier {
  readonly name = "coinflip"; // the spec prefix: coinflip:<model>
  readonly capabilities = new SystemOneCapabilities({
    question_types: ["binary", "choice"], // score is filled in by the SDK
    egress: "local", // "remote" if it calls a service
  });

  constructor(readonly model = "v1") {}

  async classify(state: State, questions: Record<string, Question>): Promise<SystemOneRawResult> {
    for (const [qid, q] of Object.entries(questions)) {
      // refuse kinds you did not declare
      if (!this.capabilities.question_types.has(q.kind)) {
        throw new SystemOneCapabilityError(`coinflip cannot answer a ${q.kind} question ('${qid}')`);
      }
    }
    try {
      const distributions: Record<string, Distribution> = {};
      for (const [qid, q] of Object.entries(questions)) {
        if (q instanceof BinaryQuestion) {
          distributions[qid] = { true: 0.5, false: 0.5 };
        } else if (q instanceof ChoiceQuestion) {
          const labels = [...q.labels.keys()];
          distributions[qid] = Object.fromEntries(labels.map((l) => [l, 1 / labels.length]));
        }
      }
      return new SystemOneRawResult({ distributions, model: this.model });
    } catch (e) {
      // every failure -> a SystemOneError
      throw new SystemOneBackendError(`coinflip failed (${(e as Error).name})`, {
        backend: this.name,
        originalError: e as Error,
      });
    }
  }
}

/** What registration names: called with the model part of the spec. */
export const makeClassifier = (model: string): CoinFlipClassifier => new CoinFlipClassifier(model);
```

### 9.2 · Register it, and use it

At runtime, in an app or a test:

```ts
import { registerBackend, type SystemOneClassifier } from "shyftlabs-continuum-ts/system-one";

declare function makeClassifier(model: string): SystemOneClassifier; // from §9.1

registerBackend("coinflip", makeClassifier);
```

Or let users install it and have it picked up, the counterpart of Python's
`continuum.system_one` entry-point group. Declare it in the backend package's
`package.json`:

```json
{
  "name": "my-coinflip-backend",
  "continuum": { "systemOne": { "coinflip": "my-coinflip-backend#makeClassifier" } }
}
```

and call `await loadSystemOnePlugins()` once at startup in the app. It reads
that field from each direct dependency, plus `CONTINUUM_SYSTEM_ONE_PLUGINS`
(`coinflip=my-coinflip-backend#makeClassifier,...`) for anything else.

> **TS difference:** npm has no entry points, so nothing is discovered at
> import time. Plugins are loaded by the explicit, async
> `loadSystemOnePlugins()` (Node, Bun and Deno; on other runtimes it loads
> nothing, so use `registerBackend`). Backend creation itself stays synchronous.

Then use it like any built-in backend: `SYSTEM_ONE_BACKEND=coinflip:v1`, or a
seam's own `systemOneBackend` / `backend`. The backend is built on first use,
so a constructor that throws `SystemOneNotConfiguredError` (a missing key)
surfaces at the first decision, and each seam falls back.

A policy store that denies by default must allow the new resource,
`system_one:<egress>:coinflip:<model>`: `egressResource(classifier)` returns it.

### 9.3 · Test it with the contract suite

```ts
import type { SystemOneClassifier } from "shyftlabs-continuum-ts/system-one";
import { defineSystemOneContract } from "shyftlabs-continuum-ts/system-one/testing";
import { describe } from "vitest";

declare class CoinFlipClassifier implements SystemOneClassifier {
  readonly name: string;
  readonly model: string;
  readonly capabilities: SystemOneClassifier["capabilities"];
  classify: SystemOneClassifier["classify"];
} // from §9.1

describe("CoinFlip", () => {
  defineSystemOneContract({ makeClassifier: () => new CoinFlipClassifier() });
});
```

It checks that the backend declares its capabilities and names itself, that
answer keys match the question IDs, that probabilities are in range and sum to
one, that undeclared kinds are refused, that failures are `SystemOneError`s,
and that it answers within `latencyBudgetMs` (500 ms at p95 by default;
pass `latencyBudgetMs` for a slower service).

> **TS difference:** Python's `SystemOneContract` base class becomes
> `defineSystemOneContract(options)`, which registers the tests with vitest's
> `it` inside your `describe` block (pass a second argument `{ it }` for another
> runner). The tests are async; vitest runs them natively, so the pytest-asyncio
> setup of the Python suite has no counterpart.

- **Pass `makeFailingClassifier`.** Without it the failure test is skipped
  silently, and a backend that leaks a raw `fetch` error passes.

### 9.4 · A remote backend

Everything above applies, plus what calling a service over the network needs:

| Concern | What to do |
|---|---|
| **`egress: "remote"`** | The policy resource becomes `system_one:remote:<prefix>:<model>`, so a rule denying `system_one:remote:*` to a `phi` run covers the new backend. A remote backend declaring `"local"` would send that data out; the SDK cannot detect it. |
| **Its own key** | Continuum's settings know only its built-in keys, so read yours yourself (an environment variable or a constructor option), and throw `SystemOneNotConfiguredError` naming the variable when it is missing. Never put the key or the response body in an error or a log line. |
| **Its own timeout** | `classify()` does not time the backend; a hung service would hang the router, loop or approval gate. Set one deadline per call (`SYSTEM_ONE_TIMEOUT_SECONDS`, `settings.systemOneTimeoutSeconds`, is the setting users expect) and give every request only what remains. |
| **The right error** | no answer in time → `SystemOneTimeoutError`; connection failure or HTTP error → `SystemOneBackendError` (with `status`); a body that is not JSON or an answer missing or malformed → `SystemOneResponseError`. |
| **Retries, if any** | Inside the deadline only; never retry a timeout: its budget is spent. |
| **Confidence and usage** | Pass the service's own figures through `raw_confidence` and `usage`. |
| **An injectable `fetch`** | So tests run against a fake service instead of the network: the latency test alone would make five paid calls per run. |

```ts
import { settings } from "shyftlabs-continuum-ts/core";
import {
  BinaryQuestion,
  type ChoiceQuestion,
  type Distribution,
  type Question,
  type State,
  SystemOneBackendError,
  SystemOneCapabilities,
  SystemOneCapabilityError,
  type SystemOneClassifier,
  SystemOneNotConfiguredError,
  SystemOneRawResult,
  SystemOneResponseError,
  SystemOneTimeoutError,
} from "shyftlabs-continuum-ts/system-one";

interface AcmeOptions {
  model?: string;
  apiKey?: string | null;
  baseUrl?: string;
  timeout?: number | null; // seconds
  fetch?: typeof fetch; // injected in tests
}

/** acme:<model>: a hosted typed-decision service. */
export class AcmeClassifier implements SystemOneClassifier {
  readonly name = "acme";
  readonly capabilities = new SystemOneCapabilities({
    question_types: ["binary", "choice"],
    egress: "remote", // state leaves the process: policy sees system_one:remote:acme:<model>
  });
  readonly model: string;
  readonly #key: string;
  readonly #url: string;
  readonly #timeout: number;
  readonly #fetch: typeof fetch;

  constructor(options: AcmeOptions = {}) {
    const key = options.apiKey ?? process.env.ACME_API_KEY;
    if (!key) {
      throw new SystemOneNotConfiguredError("The acme backend needs an API key: set ACME_API_KEY.");
    }
    this.model = options.model ?? "acme-1";
    this.#key = key;
    this.#url = `${(options.baseUrl ?? "https://api.acme.example").replace(/\/+$/, "")}/v1/decide`;
    this.#timeout = options.timeout ?? settings.systemOneTimeoutSeconds;
    this.#fetch = options.fetch ?? fetch;
  }

  async classify(state: State, questions: Record<string, Question>): Promise<SystemOneRawResult> {
    for (const [qid, q] of Object.entries(questions)) {
      if (!this.capabilities.question_types.has(q.kind)) {
        throw new SystemOneCapabilityError(`acme cannot answer a ${q.kind} question ('${qid}')`);
      }
    }
    const asked = Object.entries(questions).map(([qid, q]) => [qid, this.#wire(q)]);
    const body = await this.#post({ model: this.model, state, questions: Object.fromEntries(asked) });
    return this.#parse(body, questions);
  }

  #wire(q: Question): Record<string, unknown> {
    if (q instanceof BinaryQuestion) return { type: "yes_no", text: q.instructions };
    return { type: "pick_one", text: q.instructions, options: [...(q as ChoiceQuestion).labels.keys()] };
  }

  async #post(payload: unknown): Promise<Record<string, unknown>> {
    // The SDK does not time the call: you must. One deadline for the whole call.
    const signal = AbortSignal.timeout(this.#timeout * 1000);
    let r: Response;
    try {
      r = await this.#fetch(this.#url, {
        method: "POST",
        body: JSON.stringify(payload),
        headers: { Authorization: `Bearer ${this.#key}`, "Content-Type": "application/json" },
        signal,
      });
    } catch (e) {
      if (signal.aborted) {
        throw new SystemOneTimeoutError(`acme did not answer within ${this.#timeout}s.`, {
          backend: this.name,
          originalError: e as Error,
        });
      }
      throw new SystemOneBackendError(`Could not reach acme (${(e as Error).name}).`, {
        backend: this.name,
        originalError: e as Error,
      });
    }
    if (!r.ok) {
      // status only: never the body, never the key
      throw new SystemOneBackendError(`acme returned HTTP ${r.status}.`, {
        backend: this.name,
        status: r.status,
      });
    }
    try {
      return (await r.json()) as Record<string, unknown>;
    } catch (e) {
      throw new SystemOneResponseError("acme returned a body that is not JSON.", { originalError: e as Error });
    }
  }

  #parse(body: Record<string, unknown>, questions: Record<string, Question>): SystemOneRawResult {
    const distributions: Record<string, Distribution> = {};
    const confidence: Record<string, number> = {};
    try {
      const answers = body.answers as Record<string, Record<string, unknown>>;
      for (const [qid, q] of Object.entries(questions)) {
        const a = answers[qid] as Record<string, unknown>;
        if (q instanceof BinaryQuestion) {
          const p = Number(a.p_yes);
          if (!Number.isFinite(p)) throw new TypeError("p_yes");
          distributions[qid] = { true: p, false: 1 - p };
        } else {
          const scores = a.scores as Record<string, unknown>;
          const labels = [...(q as ChoiceQuestion).labels.keys()];
          distributions[qid] = Object.fromEntries(labels.map((l) => [l, Number(scores[l])]));
        }
        if (typeof a.confidence === "number") confidence[qid] = a.confidence;
      }
    } catch (e) {
      throw new SystemOneResponseError(`acme's answer is malformed (${(e as Error).name}).`, {
        originalError: e as Error,
      });
    }
    return new SystemOneRawResult({
      distributions,
      raw_confidence: confidence,
      model: typeof body.model === "string" ? body.model : this.model,
      usage: (body.usage as Record<string, unknown> | undefined) ?? {},
    });
  }
}

export const makeClassifier = (model: string): AcmeClassifier => new AcmeClassifier({ model });
```

Its contract test runs against a fake service, and against one that fails:

```ts
import type { SystemOneClassifier } from "shyftlabs-continuum-ts/system-one";
import { defineSystemOneContract } from "shyftlabs-continuum-ts/system-one/testing";
import { describe } from "vitest";

declare class AcmeClassifier implements SystemOneClassifier {
  constructor(options: { apiKey?: string; fetch?: typeof fetch });
  readonly name: string;
  readonly model: string;
  readonly capabilities: SystemOneClassifier["capabilities"];
  classify: SystemOneClassifier["classify"];
} // from above

/** Answers like the real service, without the network. */
const fakeAcme: typeof fetch = async (_url, init) => {
  const asked = JSON.parse(String(init?.body)).questions as Record<
    string,
    { type: string; options?: string[] }
  >;
  const answers = Object.fromEntries(
    Object.entries(asked).map(([qid, q]) => [
      qid,
      q.type === "yes_no"
        ? { p_yes: 0.2, confidence: 0.9 }
        : {
            scores: Object.fromEntries((q.options ?? []).map((o, _, all) => [o, 1 / all.length])),
            confidence: 0.8,
          },
    ]),
  );
  return Response.json({ model: "acme-1", answers, usage: { cost: 0.0001 } });
};

describe("Acme", () => {
  defineSystemOneContract({
    makeClassifier: () => new AcmeClassifier({ apiKey: "test-key", fetch: fakeAcme }),
    makeFailingClassifier: () =>
      new AcmeClassifier({ apiKey: "test-key", fetch: async () => new Response(null, { status: 500 }) }),
  });
});
```

If the service speaks the same typed-decision format as Jev, the SDK's
`JevOpenRouterClassifier` (`shyftlabs-continuum-ts/system-one/backends/jev`) shows a backend
that differs from Jev only in its name, key, base URL and path. Subclassing it
relies on internal names (the key setting, the request path,
`shyftlabs-continuum-ts/system-one/backends/typed-wire`), though, so a package outside the
SDK is safer with its own class.

---

## 10 · Gotchas

- **`SYSTEM_ONE_BACKEND` alone does nothing.** Each seam must opt in in code.
- **`laya:` and `laya-mlx:` are not available in TS.** They raise
  `SystemOneNotConfiguredError` at the first decision; seams fall back. A
  Python deployment that used Laya keeps that worker in Python or moves to
  `jev:` / `openrouter:` / `local:`, re-measuring thresholds (§4).
- **Thresholds are per backend.** A router floor measured on Jev is wrong for
  local NLI, which reports no confidence and so never meets a floor.
- **`local:` needs ONNX weights** and the `@huggingface/transformers` peer, and
  does not run on edge runtimes.
- **Third-party plugins are not auto-discovered.** Call
  `await loadSystemOnePlugins()` at startup, or `registerBackend(...)`.
- **The kill switch is live.** `SYSTEM_ONE_DISABLED` is read on every decision,
  and `classify()` refuses while it is set, so a direct call cannot bypass it.
