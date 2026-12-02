"""用已安装的官方流式入口运行原生图；独立夹具替换外部边界，不开端口。"""
import asyncio
import hashlib
import json
import os
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from uuid import uuid4

import httpx
from server import app

ROOT = Path(__file__).resolve().parent
SCENARIOS = (
    ("empty", "empty", "empty", 0, 0, 0),
    ("malformed", "list-failed", "pending_response_invalid", 0, 0, 0),
    ("completed", "finished", "max_events", 1, 1, 0),
    ("conflict_then_completed", "finished", "max_events", 2, 1, 1),
    ("unknown", "finished", "max_events", 1, 1, 0),
    ("all_conflict", "finished", "drained", 100, 0, 100),
)


class CallbackFixture:
    def __init__(self, process):
        self.process = process
        self.completed = []
        self.lock = asyncio.Lock()

    async def request(self, value):
        async with self.lock:
            self.process.stdin.write(json.dumps(value).encode() + b"\n")
            await self.process.stdin.drain()
            line = await self.process.stdout.readline()
            assert line, "离线组件进程没有回执"
            reply = json.loads(line)
            assert not reply.get("error"), reply
            return reply

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_args):
        return False

    async def post(self, _url, json, **_kwargs):
        if json.get("action") == "progress" and json.get("status") == "completed":
            self.completed.append(json["node_id"].split("/")[-1])
        return httpx.Response(200, request=httpx.Request("POST", _url), json=await self.request(json))


async def run_stream(client, callback, graph, input_value):
    flow_id, run_id = str(uuid4()), str(uuid4())
    run_path = f"/hep/runs/{run_id}"
    registration = {"bundle": {"typescript": "offline-fixture"}, "input": input_value,
                    "callback": "http://fixture.invalid", "token": "offline"}
    stream_request = {"flow_id": flow_id, "mode": "stream", "stream_protocol": "langflow", "expose_graph_state": True}
    with patch("server.httpx", SimpleNamespace(AsyncClient=lambda **_kwargs: callback)):
        assert (await client.post(run_path, json=registration)).status_code == 200
        try:
            upload = await client.post("/flows/upload/", json={"id": flow_id, "name": "待研判离线夹具", "data": graph})
            assert upload.status_code == 201, upload.text
            stream = await asyncio.wait_for(client.post("/api/v2/workflows", headers={"x-hep-run": run_id}, json=stream_request), 90)
        finally:
            await client.delete(f"/flows/{flow_id}")
            await client.delete(run_path)
    assert stream.status_code == 200, stream.text
    events = [json.loads(line[6:]) for line in stream.text.splitlines() if line.startswith("data: ")]
    errors = [event for event in events if event.get("event") == "error"]
    assert not errors, errors
    assert any(event.get("event") == "end" for event in events), "缺少官方流完结事件"
    return [event["data"]["build_data"] for event in events if event.get("event") == "end_vertex"]


async def verify(client, process, graph, scenario, terminal, reason, count, attempted, skipped):
    outputs = {n["id"] for n in graph["nodes"] if n["data"]["node"]["is_output"]}
    callback = CallbackFixture(process)
    init = (await callback.request({"case": scenario}))["value"]
    nodes = await run_stream(client, callback, graph, init["input"])
    ends = [node for node in nodes if node["id"] in outputs]
    assert [node["id"] for node in ends] == [terminal], (scenario, [node["id"] for node in ends])
    assert [node for node in callback.completed if node in outputs] == [terminal], callback.completed
    result = ends[0]["data"]["artifacts"]["result"]["raw"]
    counts = (result["stopped_reason"], result["attempted"], result["skipped_claim_rejected"])
    assert counts == (reason, attempted, skipped), (scenario, counts)
    if scenario == "unknown":
        assert result["results"][0]["status"] == "unknown", result
    artifacts = (await callback.request({"action": "test-artifacts", "result": result}))["value"]
    assert len(artifacts) == (1 if scenario in {"completed", "conflict_then_completed"} else 0), artifacts
    for artifact in artifacts:
        descriptor, body = result["results"][-1]["report"], artifact["body"].encode("utf-8")
        assert descriptor["id"] == artifact["id"]
        assert (descriptor["bytes"], descriptor["sha256"]) == (len(body), hashlib.sha256(body).hexdigest())
        assert artifact["body"] not in json.dumps(result, ensure_ascii=False)
    assert callback.completed.count("list-pending") == 1, callback.completed
    assert callback.completed.count("select") == callback.completed.count("analyze") == count, callback.completed
    observations = (await callback.request({"action": "test-observations"}))["value"]
    expected_reads = 10 if scenario == "all_conflict" else 1
    assert observations["events"] == ["describe"] + ["get"] * expected_reads, observations
    assert observations["calls"] == [f"INC-20260101-{i:06d}" for i in range(1, count + 1)], observations
    print(f"{scenario}: {terminal}, {count} fixture calls", flush=True)


async def main():
    graph = json.loads((ROOT.parent / "flow.json").read_text())["data"]
    process = await asyncio.create_subprocess_exec(
        "node", str(ROOT / "graph-components.mjs"), stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE, limit=256 * 1024,
    )
    try:
        with patch.dict(os.environ, {"LANGFLOW_API_KEY": "offline"}):
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url="http://fixture.invalid", headers={"x-api-key": "offline"}) as client:
                for scenario in SCENARIOS:
                    await verify(client, process, graph, *scenario)
    finally:
        process.stdin.close()
        await process.wait()
    assert process.returncode == 0


def test_native_pending_stream():
    asyncio.run(main())


if __name__ == "__main__":
    test_native_pending_stream()
