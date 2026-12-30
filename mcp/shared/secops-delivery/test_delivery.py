"""用实际 LFX 画布注入回传断连。仅替换回调端点，不访问 SOC。"""
import json
import unittest
from pathlib import Path

import httpx
from hep_lfx import current_run, run_graph

MCP = Path(__file__).resolve().parents[2]


def load(name):
    flow = json.loads((MCP / "compositions" / name / "flow.json").read_text())
    modules = {key: (MCP / path).read_text() for key, path in flow["metadata"]["hep"].get("modules", {}).items()}
    return dict(flow=flow, modules=modules, typescript="fixture", children={})


class Delivery(unittest.IsolatedAsyncioTestCase):
    async def execute(self, name, handler):
        bundle = load(name)
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            token = current_run.set(dict(client=client, callback="http://local", token="fixture", bundle=bundle))
            try:
                return await run_graph(bundle["flow"], {}, "root")
            finally:
                current_run.reset(token)

    async def test_batch_failure_does_not_cancel_siblings(self):
        lost, seen = set(), []
        def reply(req):
            v = json.loads(req.content)
            node = v["node_id"]
            if v["action"] == "progress":
                # 实际断点在批次计数回传及单项输入。两个位置各丢一次。
                if (node.endswith("[0]/input") or "completed" in v) and node not in lost:
                    lost.add(node)
                    raise httpx.ReadError("reset")
                return httpx.Response(200, json={"value": None})
            name = v["input"]["method"]
            value = v["input"]["value"]
            if name == "mode":
                value = {"mode": "rules"}
            if name == "rules":
                value = {"items": [{"ruleId": i} for i in range(11)]}
            if name == "path":
                i = value["item"]["ruleId"]
                seen.append(i)
                if i == 2:
                    return httpx.Response(200, json={"error": "路径服务暂不可用"})
            if name == "assess":
                value = {**value["item"], "status": "normal"}
            return httpx.Response(200, json={"value": value})
        result = await self.execute("inspection-reachability", reply)
        self.assertEqual(len(lost), 2)
        self.assertEqual(sorted(seen), list(range(11)))
        self.assertEqual([i["ruleId"] for i in result["items"]], list(range(11)))
        self.assertEqual([i["status"] for i in result["items"]].count("normal"), 10)
        self.assertFalse(result["items"][2]["complete"])
        self.assertEqual(result["items"][2]["status"], "failed")

    async def test_unavailable_child_is_not_a_success(self):
        from delivery import child, DeliveryLost
        async def lost():
            raise ValueError("wrapped") from DeliveryLost("断连")
        async def refused():
            raise RuntimeError("未授权")
        result = await child(lost, "baseline")
        self.assertFalse(result.data["complete"])
        self.assertEqual(result.data["status"], "failed")
        with self.assertRaises(RuntimeError):
            await child(refused, "baseline")

    async def test_transport_boundaries(self):
        from delivery import Delivery
        for action, error, expected in [
            ("component", httpx.ReadError("reset"), 2),
            ("progress", httpx.ConnectError("reset"), 2),
            ("invoke", httpx.ReadError("reset"), 1),
            ("component", httpx.ReadTimeout("slow"), 1),
            ("component", RuntimeError("denied"), 1),
        ]:
            seen = []
            def reply(req):
                seen.append(req.content)
                raise error
            async with httpx.AsyncClient(transport=httpx.MockTransport(reply)) as client:
                with self.assertRaises((RuntimeError, httpx.HTTPError)):
                    await Delivery(client).post("http://local", json={"action": action, "input": {}, "name": "path"})
            self.assertEqual(len(seen), expected)
            self.assertEqual(seen[-1], seen[0])
