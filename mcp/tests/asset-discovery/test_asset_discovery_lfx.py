"""Run the saved flow on official LFX with an in-memory TS worker callback."""

import asyncio
import hashlib
import json
from pathlib import Path

import pytest
from hep_lfx import current_run
from lfx.graph import Graph


FLOW_PATH = (Path(__file__).resolve().parents[2] / "compositions" / "asset-discovery") / "flow.json"
MOCK_TYPESCRIPT = "/* The graph test does not execute TypeScript. */"
TERMINALS = {"single-result", "range-result"}


class Reply:
    def __init__(self, value):
        self.value = value

    def raise_for_status(self):
        pass

    def json(self):
        return {"value": self.value}


class Worker:
    def __init__(self, branch, fail_at):
        self.branch = branch
        self.fail_at = fail_at
        self.calls = []
        self.completed = []

    async def post(self, _url, *, json, headers, **_kwargs):
        if json["action"] == "progress":
            if json["status"] == "completed":
                self.completed.append(json["node_id"])
            return Reply(None)

        assert json["action"] == "component"
        assert json["module_digest"] == hashlib.sha256(MOCK_TYPESCRIPT.encode()).hexdigest()
        name, value = json["name"], json["input"]
        self.calls.append((name, json["node_id"], value))
        if name == "route":
            return Reply({
                "branch": self.branch,
                "facts": {"target": value["ranges"], "steps": []},
            })
        if name == "result":
            complete = "outcome" not in value
            return Reply({"status": "completed" if complete else "failed", "complete": complete, **value})
        if "outcome" in value:
            return Reply(value)
        if name == self.fail_at:
            return Reply({**value, "outcome": "failed", "error": name})
        return Reply({**value, "facts": {**value["facts"], "steps": [*value["facts"]["steps"], name]}})


@pytest.fixture
def native():
    return json.loads(FLOW_PATH.read_text(encoding="utf-8"))


def test_route_ports_connect_to_their_branch(native):
    route = next(n["data"]["node"] for n in native["data"]["nodes"] if n["id"] == "route")
    assert {p["name"] for p in route["outputs"]} == {"single", "range"}
    assert all(p["group_outputs"] for p in route["outputs"])
    assert {
        (e["data"]["sourceHandle"]["name"], e["target"])
        for e in native["data"]["edges"] if e["source"] == "route"
    } == {("single", "probe"), ("range", "plan")}


@pytest.mark.parametrize(
    ("branch", "target", "steps", "fail_at"),
    [
        ("single", "192.0.2.7", ("probe", "identify"), None),
        ("range", "192.0.2.0/30", ("plan", "verify", "start", "observe"), None),
        ("single", "192.0.2.7", ("probe", "identify"), "probe"),
        ("range", "192.0.2.0/30", ("plan", "verify", "start", "observe"), "verify"),
    ],
    ids=["single", "range", "probe-error", "verify-error"],
)
def test_saved_graph_builds_only_one_terminal(native, branch, target, steps, fail_at):
    terminals = [n["id"] for n in native["data"]["nodes"] if n["data"]["node"].get("is_output")]
    assert len(terminals) == 2 and set(terminals) == TERMINALS
    worker = Worker(branch, fail_at)
    run_input = {"ranges": target}

    async def execute():
        token = current_run.set({
            "input": run_input,
            "client": worker,
            "callback": "http://worker.invalid",
            "token": "mock",
            "bundle": {"typescript": MOCK_TYPESCRIPT},
        })
        try:
            graph = Graph.from_payload(native)
            # Check the raw official outputs; the platform helper extracts only one.
            return await graph.arun(inputs=[{}], outputs=terminals, fallback_to_env_vars=False)
        finally:
            current_run.reset(token)

    runs = asyncio.run(execute())
    assert len(runs) == 1
    assert len(runs[0].outputs) == 1
    terminal = f"root/{branch}-result"
    assert [node_id for node_id in worker.completed if node_id.removeprefix("root/") in TERMINALS] == [terminal]
    assert [(name, node_id) for name, node_id, _ in worker.calls] == [
        ("route", "root/route"), *((step, f"root/{step}") for step in steps), ("result", terminal),
    ]
    assert worker.calls[0][2] == run_input
    assert worker.calls[1][2] == {
        "branch": branch,
        "facts": {"target": target, "steps": []},
    }
    completed_steps = steps[:steps.index(fail_at)] if fail_at else steps
    assert runs[0].outputs[0].artifacts["result"]["raw"] == {
        "status": "failed" if fail_at else "completed",
        "complete": fail_at is None,
        "branch": branch,
        "facts": {"target": target, "steps": list(completed_steps)},
        **({"outcome": "failed", "error": fail_at} if fail_at else {}),
    }
