"""Generate conformance/fixtures/temporal/*.json from the real continuum.temporal.workflows (spec 07 3.1).

    PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=reference/continuum-python/src \
        python3.13 conformance/generators/python/generate_temporal.py

Needs temporalio. The workflow methods run outside Temporal, with workflow.start_activity /
execute_activity replaced by fakes that return the generated activity results.

agent-parallel-merge     AgentWorkflow._run_parallel_step: `_last_output` after merging generated
                         results (structured = json.dumps with collision suffixes, first_success,
                         concatenate), agent names that repeat, look like integers or are missing
parallel-workflow-merge  ParallelAgentWorkflow.run: `content` (structured = Python dict repr keyed by
                         agent name, duplicates overwrite)
conditional-branch       AgentWorkflow._run_conditional_step: which branch a condition answer takes
"""

from __future__ import annotations

import asyncio

from _common import FIXTURES, case, run
from generate_pycompat import rand_str
from temporalio import workflow

from continuum.temporal.types import AgentActivityResult, ConditionalStep, ParallelStep, WorkflowInput
from continuum.temporal.workflows.agent_workflow import AgentWorkflow
from continuum.temporal.workflows.parallel_workflow import ParallelAgentWorkflow, ParallelWorkflowInput

OUT = FIXTURES
N = 150
NAMES = ["writer", "critic", "a", "7", "12", "agent-1", "Ünï", "it's", 'say "hi"', ""]
STRATEGIES = ["structured", "structured", "first_success", "concatenate", "other"]
TRUTHY = ["true", "yes", "1", "approved", "continue"]
SPACES = ["", " ", "\t", "\n", " ", " ", "　", "\x1c", "\x85"]


def gen_result(r):
    content = r.choice(["", rand_str(r, 12)])
    agents = [r.choice(NAMES)] if r.random() < 0.8 else []
    return {"content": content, "status": r.choice(["success", "error", "success"]), "agents_used": agents}


def call(method, patch_name, results):
    """Run `method()` with workflow.<patch_name> returning `results` in order."""
    queue = list(results)

    def fake(_name, _params, **_kw):
        async def done():
            return AgentActivityResult(**queue.pop(0))

        return done()

    saved = getattr(workflow, patch_name)
    setattr(workflow, patch_name, fake)
    try:
        return asyncio.run(method())
    finally:
        setattr(workflow, patch_name, saved)


def agent_parallel_merge(r):
    cases = []
    for i in range(N):
        results = [gen_result(r) for _ in range(r.randint(1, 5))]
        strategy = r.choice(STRATEGIES)
        last = rand_str(r, 6)
        step = ParallelStep(
            agents=[{"agent_name": f"x{j}"} for j in range(len(results))], merge_strategy=strategy
        )
        wf = AgentWorkflow()
        wf._last_output = last
        call(lambda: wf._run_parallel_step(step, WorkflowInput(steps=[], initial_input="")),
             "start_activity", results)
        inp = {"merge_strategy": strategy, "last_output": last, "results": results}
        cases.append(case("temporal", "agent-parallel-merge", i, "derive", "bytes", inp, wf._last_output))
    return cases


def parallel_workflow_merge(r):
    cases = []
    for i in range(N):
        names = [r.choice(NAMES) for _ in range(r.randint(1, 5))]
        results = [gen_result(r) for _ in names]
        strategy = r.choice(STRATEGIES)
        inp = ParallelWorkflowInput(agent_names=names, initial_input="in", merge_strategy=strategy)
        out = call(lambda: ParallelAgentWorkflow().run(inp), "start_activity", results)
        data = {"agent_names": names, "merge_strategy": strategy, "results": results}
        cases.append(case("temporal", "parallel-workflow-merge", i, "derive", "bytes", data, out.content))
    return cases


def conditional_branch(r):
    cases = []
    for i in range(N):
        word = r.choice(TRUTHY + ["false", "no", "0", "", rand_str(r, 6)])
        word = "".join(c.upper() if r.random() < 0.4 else c for c in word)
        content = r.choice(SPACES) + word + r.choice(SPACES)
        step = ConditionalStep(
            condition_agent="cond",
            if_true=[{"type": "agent", "agent_name": "T"}],
            if_false=[{"type": "agent", "agent_name": "F"}],
        )
        wf = AgentWorkflow()
        taken = []

        async def branch(s, _wf):
            taken.append(s.agent_name)

        wf._run_agent_step = branch
        cond = {"content": content, "status": "success", "agents_used": ["cond"]}
        call(lambda: wf._run_conditional_step(step, WorkflowInput(steps=[], initial_input="")),
             "execute_activity", [cond])
        cases.append(case("temporal", "conditional-branch", i, "derive", "bytes", {"content": content}, taken[0]))
    return cases


GENERATORS = {
    "agent-parallel-merge": agent_parallel_merge,
    "parallel-workflow-merge": parallel_workflow_merge,
    "conditional-branch": conditional_branch,
}


def main() -> None:
    run(GENERATORS, OUT, "temporal")


if __name__ == "__main__":
    main()
