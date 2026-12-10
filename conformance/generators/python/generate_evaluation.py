"""Generate conformance/fixtures/evaluation/*.json from the real continuum.evaluation (spec 07 3.7, 3.8).

    PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src \
        python3.13 conformance/generators/python/generate_evaluation.py

parse-json-response  evaluator_agent._parse_json_response: the dict, or _ParseError and its message
                     (length and preview count code points). No NaN/Infinity literals: Python's json
                     accepts them, JSON.parse does not.
judge-criterion      EvaluatorAgent._judge_criterion with a fake llm_client: the exact messages (prompt
                     text), the LLMConfig sent, and the CriterionScore (clamp, passed, reasoning,
                     parse-failure and exception paths) plus usage.
eval-result          EvalResult.compute_overall(threshold).to_dict() (created_at dropped), and the
                     from_dict -> to_dict round trip of that dict.
eval-case            EvalCase.from_dict(d).to_dict(): defaults and context coercion, or the TypeError.
"""

from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace

from _common import FIXTURES, case, error, run
from generate_pycompat import rand_str

from continuum.evaluation.evaluator_agent import EvaluatorAgent, _parse_json_response, _ParseError
from continuum.evaluation.types import CriterionScore, EvalCase, EvalResult

OUT = FIXTURES
N = 120
CRITERIA = ["correctness", "helpfulness", "tone", "it's", "Ünï"]
MODELS = ["gpt-4o-mini", "claude-haiku-4.5", "gemini/gemini-2.5-flash"]
JUNK = ["", " ", "\n", "Here is my evaluation:\n", "```json\n", "\n```", "}{", "{", "}", "note: "]


def rand_dict(r, depth=0):
    d = {}
    for _ in range(r.randint(0, 4)):
        roll = r.random()
        k = rand_str(r, 6) or "k"
        if roll < 0.3:
            d[k] = rand_str(r, 10)
        elif roll < 0.5:
            d[k] = round(r.uniform(-2, 2), 3)
        elif roll < 0.6:
            d[k] = r.choice([True, False, None])
        elif roll < 0.8 and depth < 2:
            d[k] = rand_dict(r, depth + 1)
        else:
            d[k] = [rand_str(r, 4) for _ in range(r.randint(0, 3))]
    return d


def judge_json(r):
    """An LLM judge reply as a dict with generated score/passed/reasoning variants."""
    d = {}
    roll = r.random()
    if roll < 0.45:
        d["score"] = round(r.uniform(-0.5, 1.5), r.randint(1, 4))
    elif roll < 0.55:
        d["score"] = r.randint(-2, 3)
    elif roll < 0.65:
        d["score"] = r.choice([" 0.8 ", "1e-1", "0.5", "abc", "", "inf", "-inf", "nan", "1_0"])
    elif roll < 0.75:
        d["score"] = r.choice([None, True, False, [0.5], {"v": 1}])
    if r.random() < 0.7:
        d["passed"] = r.choice([True, False, None, "false", "", 0, 1, [], {}])
    roll = r.random()
    if roll < 0.6:
        d["reasoning"] = rand_str(r, 30)
    elif roll < 0.75:
        d["reasoning"] = r.choice([None, 3, True, ["a", "b"], {"x": "y"}])
    return d


def wrap(r, text):
    return r.choice(JUNK) + text + r.choice(JUNK)


def reply_text(r):
    roll = r.random()
    if roll < 0.55:
        return json.dumps(judge_json(r), ensure_ascii=r.random() < 0.5)
    if roll < 0.8:
        return wrap(r, json.dumps(judge_json(r)))
    if roll < 0.9:
        return r.choice(["", "   ", "not json", "[1, 2]", "{bad json}", "42"]) + rand_str(r, 5)
    return rand_str(r, 260)  # long free text: length/preview by code points


def parse_json_response(r):
    cases = []
    for i in range(N):
        roll = r.random()
        if roll < 0.3:
            text = json.dumps(rand_dict(r), ensure_ascii=r.random() < 0.5)
        elif roll < 0.6:
            text = wrap(r, json.dumps(rand_dict(r)))
        elif roll < 0.7:
            text = json.dumps([rand_dict(r)])
        else:
            text = reply_text(r)
        try:
            expected = _parse_json_response(text)
        except _ParseError as e:
            expected = error(e)
        cases.append(case("evaluation", "parse-json-response", i, "derive", "json", {"text": text}, expected))
    return cases


class FakeLLM:
    def __init__(self, content, usage):
        self.content, self.usage, self.calls = content, usage, []

    async def chat(self, messages, config, auto_session):
        self.calls.append((messages, config, auto_session))
        if self.content is None:
            raise RuntimeError("provider down")
        return SimpleNamespace(content=self.content, usage=self.usage)


def judge_criterion(r):
    cases = []
    for i in range(N):
        criterion = r.choice(CRITERIA + [rand_str(r, 8)])
        rubrics = {criterion: rand_str(r, 20)} if r.random() < 0.3 else {}
        case_d = {
            "input_text": rand_str(r, 20),
            "expected_output": r.choice([None, "", rand_str(r, 15)]),
            "context": [rand_str(r, 10) for _ in range(r.choice([0, 0, 1, 3]))],
            "case_id": "case_x",
        }
        response = rand_str(r, 25)
        roll = r.random()
        content = None if roll < 0.06 else "" if roll < 0.1 else reply_text(r)  # None: chat() raises
        raises = content is None
        usage = None
        if r.random() < 0.7:
            usage = SimpleNamespace(**{k: r.choice([None, r.randint(0, 500)]) for k in
                                       ("prompt_tokens", "completion_tokens", "total_tokens")})
        threshold = r.choice([0.7, 0.5, 0.0, 1.0, round(r.random(), 2)])
        model = r.choice(MODELS)
        temperature = r.choice([0.0, None, 0.3])
        agent = EvaluatorAgent(name="judge", criteria=[criterion], pass_threshold=threshold,
                               judge_model=model, judge_temperature=temperature, rubrics=rubrics)
        llm = FakeLLM(content, usage)
        score, used = asyncio.run(agent._judge_criterion(
            criterion=criterion, case=EvalCase.from_dict(case_d), agent_response_text=response,
            llm_client=llm))
        messages, config, auto_session = llm.calls[0]
        inp = {
            "criterion": criterion, "rubrics": rubrics, "case": case_d, "response": response,
            "content": content, "usage": vars(usage) if usage else None,
            "pass_threshold": threshold, "judge_model": model, "judge_temperature": temperature,
        }
        expected = {
            "messages": messages,
            "config": {"model": config.model, "temperature": config.temperature,
                       "max_tokens": config.max_tokens, "auto_session": auto_session},
            "score": score.to_dict(),
            "usage": [used.prompt_tokens, used.completion_tokens, used.total_tokens],
        }
        cases.append(case("evaluation", "judge-criterion", i, "derive", "json", inp, expected))
    return cases


def without_created_at(d):
    return {k: v for k, v in d.items() if k != "created_at"}


def eval_result(r):
    cases = []
    for i in range(N):
        scores = [
            {"criterion": rand_str(r, 8), "score": round(r.random(), r.randint(1, 3)),
             "passed": r.choice([True, False]), "reasoning": rand_str(r, 12),
             "metadata": rand_dict(r)}
            for _ in range(r.choice([0, 1, 2, 3, 5]))
        ]
        meta = rand_dict(r)
        if r.random() < 0.5:
            meta["_usage"] = {"prompt_tokens": 1}
            meta["_private"] = rand_str(r, 4)
        fields = {
            "evaluator_name": rand_str(r, 8), "case_id": rand_str(r, 8),
            "agent_response": rand_str(r, 15), "latency_ms": r.randint(0, 10**6),
            "langfuse_trace_id": r.choice([None, rand_str(r, 10)]),
        }
        threshold = r.choice([0.7, 0.5, 0.0, 1.0, round(r.random(), 2)])
        res = EvalResult(scores=[CriterionScore(**s) for s in scores], metadata=meta, **fields)
        res.compute_overall(threshold)
        computed = res.to_dict()
        roundtrip = EvalResult.from_dict(computed).to_dict()
        inp = {"scores": scores, "metadata": meta, "fields": fields, "threshold": threshold}
        expected = {"computed": without_created_at(computed), "roundtrip": without_created_at(roundtrip)}
        cases.append(case("evaluation", "eval-result", i, "derive", "json", inp, expected))
    return cases


def eval_case(r):
    cases = []
    for i in range(N):
        d = {"case_id": rand_str(r, 8)}
        if r.random() < 0.8:
            d["input_text"] = rand_str(r, 15)
        if r.random() < 0.6:
            d["expected_output"] = r.choice([None, rand_str(r, 10)])
        roll = r.random()
        if roll < 0.4:
            d["context"] = [rand_str(r, 8) for _ in range(r.randint(0, 3))]
        elif roll < 0.6:
            d["context"] = rand_str(r, 8)
        elif roll < 0.75:
            d["context"] = r.choice([123, 1.5, None, True, {"a": "b"}])
        if r.random() < 0.6:
            d["metadata"] = rand_dict(r)
        try:
            expected = EvalCase.from_dict(d).to_dict()
        except TypeError as e:
            expected = error(e)
        cases.append(case("evaluation", "eval-case", i, "derive", "json", d, expected))
    return cases


GENERATORS = {
    "parse-json-response": parse_json_response,
    "judge-criterion": judge_criterion,
    "eval-result": eval_result,
    "eval-case": eval_case,
}


def main() -> None:
    run(GENERATORS, OUT, "evaluation")


if __name__ == "__main__":
    main()
