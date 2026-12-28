"""对冻结的 Python 模块回放不连接 SOC 的资产发现合同用例。"""

import asyncio
import json
import sys
import unittest
from contextlib import contextmanager
from unittest.mock import patch


sys.path.insert(0, sys.argv.pop(1))
from hep_lfx import McpInvocationError, business, current_run


BUNDLE = json.load(sys.stdin)
CONFIG = {"connections": {"master": "ai-soc-master"}}
FINGERPRINTS = {"ai-soc-master": "fixture-soc"}
RANGE = {"ranges": "192.0.2.0/30", "excluded_ranges": "192.0.2.1"}
SINGLE = {"ranges": "192.0.2.2"}
SCOPE = {"includedRanges": RANGE["ranges"], "excludedRanges": RANGE["excluded_ranges"], "autoAdopt": False}
PREVIEW_ID, TASK_ID, FINDING_ID = 9223372036854775801, 9223372036854775802, 9223372036854775803
PREVIEW_HASH = "preview-fixture-value"
PRIVATE = "REDACT-ME-TEST-STRING"
PROBE, IDENTIFY = "create_soc_asset_probe", "create_soc_discovery_identify"
PLAN, CHECK = "create_soc_discovery_tasks", "get_soc_discovery_tasks_scope"
START, OBSERVE = "start_soc_discovery_tasks", "get_soc_discovery_tasks_by_task_id"


def _reply(data):
    return {"content": [{"type": "text", "text": json.dumps({"code": 200, "data": data})}]}


def _task(task_id=TASK_ID, status="done", **fields):
    return {"id": task_id, "status": status, "coverageJson": json.dumps({"previewTaskId": PREVIEW_ID, **SCOPE}),
            "total": 3, "doneCount": 3, "adoptedCount": 0, "pendingCount": 1, "unreachableCount": 2, **fields}


class Fixture:
    def __init__(self, overrides=None):
        self.overrides = overrides or {}
        self.calls, self.checkpoints, self.waits = [], [], []
        self.elapsed = 0

    async def invoke(self, connection, operation, args):
        if connection != "ai-soc-master":
            raise AssertionError(connection)
        self.calls.append((operation, args))
        if operation in self.overrides:
            return self.overrides[operation](args)
        fixture = {
            PLAN: lambda: {"taskId": PREVIEW_ID, "stage": "preview", "previewHash": PREVIEW_HASH, **SCOPE},
            CHECK: lambda: {"taskId": PREVIEW_ID, "stage": "preview", "canStart": True,
                            "requiresConfirmation": True, "previewHash": PREVIEW_HASH, **SCOPE},
            START: lambda: {"taskId": TASK_ID, "task": _task()},
            OBSERVE: lambda: {"task": {"unused": None, **_task()}, "findings": [
                {"findingId": FINDING_ID, "taskId": TASK_ID, "ip": SINGLE["ranges"], "alive": 1,
                 "identifyStatus": "done", "suggestName": "fixture-host", "credentialRef": PRIVATE}]},
            PROBE: lambda: {"ip": SINGLE["ranges"], "reachable": True},
            IDENTIFY: lambda: {"ip": SINGLE["ranges"], "suggestName": "fixture-host", "vendor": "fixture-vendor"},
        }
        try:
            return _reply(fixture[operation]())
        except KeyError:
            raise AssertionError(f"未登记的模拟操作 {operation}") from None

    async def progress(self, node, **fields):
        self.checkpoints.append((node, fields["result"]))

    async def sleep(self, seconds):
        self.elapsed += seconds
        self.waits.append(seconds)

    @contextmanager
    def bind(self, value):
        run_id = f"run-00000000-0000-4000-8000-00000000000{2 if value is SINGLE else 1}"
        run = {"bundle": BUNDLE, "config": CONFIG, "run_id": run_id, "shared": {"connection_fingerprints": FINGERPRINTS}}
        token = current_run.set(run)
        try:
            implementation = business("discovery")
            run["shared"].update(implementation.prepare(value, CONFIG, run["shared"]))
            with (patch.object(implementation, "invoke", self.invoke), patch.object(implementation, "progress", self.progress),
                  patch.object(implementation, "sleep", self.sleep), patch.object(implementation, "monotonic", lambda: self.elapsed)):
                yield implementation, run
        finally:
            current_run.reset(token)

    async def run(self, value):
        with self.bind(value) as (workflow, run):
            selected = workflow.route(value)
            steps = ("probe", "identify") if selected["branch"] == "single" else ("plan", "verify", "start", "observe")
            for name in steps:
                selected = await getattr(workflow, name)(selected, name)
            result = {**workflow.result(selected), "run_id": run["run_id"]}
            artifact, = workflow.artifacts(result, CONFIG, {"runId": run["run_id"]})
            return result, artifact, json.loads(artifact["body"])


class DiscoveryTest(unittest.IsolatedAsyncioTestCase):
    async def test_single(self):
        fixture = Fixture()
        _, _, body = await fixture.run(SINGLE)
        self.assertEqual(fixture.calls, [(PROBE, {"ip": SINGLE["ranges"], "mode": "hybrid"}), (IDENTIFY, {"ip": SINGLE["ranges"]})])
        self.assertEqual(body["excluded_ranges"], "")
        self.assertNotIn("taskId", body)
        self.assertNotIn("previewTaskId", body)
        self.assertEqual(list(body["facts"]), ["ip", "connectivity", "identification"])
        self.assertTrue(body["completion"]["complete"])

    async def test_range(self):
        fixture = Fixture()
        _, artifact, body = await fixture.run(RANGE)
        self.assertEqual(body["schema_version"], "asset-discovery/v1")
        self.assertEqual((body["previewTaskId"], body["taskId"]), (str(PREVIEW_ID), str(TASK_ID)))
        self.assertIs(body["autoAdopt"], False)
        self.assertEqual(fixture.calls, [(PLAN, SCOPE), (CHECK, {"taskId": str(PREVIEW_ID)}),
                         (START, {"taskId": str(PREVIEW_ID), "body": {"previewHash": PREVIEW_HASH}}),
                         (OBSERVE, {"taskId": str(TASK_ID)}), (CHECK, {"taskId": str(PREVIEW_ID)})])
        self.assertEqual(body["facts"]["findings"][0]["findingId"], str(FINDING_ID))
        self.assertEqual(json.loads(body["facts"]["task"]["coverageJson"])["previewTaskId"], str(PREVIEW_ID))
        self.assertEqual(body["facts"]["task"]["doneCount"], 3)
        self.assertTrue(body["completion"]["complete"])
        self.assertNotIn(PRIVATE, artifact["body"])
        self.assertNotIn(PREVIEW_HASH, json.dumps([artifact, fixture.checkpoints]))
        self.assertEqual([item["stage"] for _, item in fixture.checkpoints],
                         ["prepare-intent", "prepared", "scope", "start-intent", "started", "terminal"])

    async def test_scope_validation(self):
        fixture = Fixture()
        for bad in ({"ranges": "192.0.2.1/30"}, {"ranges": "192.0.2.2-192.0.2.1"},
                    {**RANGE, "excluded_ranges": "192.0.2.12"}, {**SINGLE, "excluded_ranges": SINGLE["ranges"]}, {"ranges": ""}):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                await fixture.run(bad)
        with fixture.bind(RANGE) as (workflow, _run):
            with self.assertRaisesRegex(ValueError, "与 Run 准备阶段记录的范围不符"):
                workflow.route(SINGLE)
        self.assertEqual(fixture.calls, [])

    async def test_dispatch_evidence(self):
        def failure(outcome):
            def invoke(_):
                raise McpInvocationError("fixture", {"outcome": outcome})
            return invoke

        cases = [(PLAN, "rejected", "soc_rejected", "rejected"),
                 (START, "not_dispatched", "not_sent", "not_sent"),
                 (START, "rejected", "soc_rejected", "rejected"),
                 (PROBE, "unknown", "acceptance_unknown", "unknown"),
                 (IDENTIFY, "not_dispatched", "not_sent", "accepted")]
        for operation, outcome, code, dispatch in cases:
            with self.subTest(operation=operation, outcome=outcome):
                fixture = Fixture({operation: failure(outcome)})
                _, _, body = await fixture.run(SINGLE if operation in (PROBE, IDENTIFY) else RANGE)
                completion = body["completion"]
                self.assertEqual((completion["code"], completion["dispatch"]), (code, dispatch))
                self.assertFalse(completion["complete"])
                self.assertEqual([name for name, _ in fixture.calls].count(operation), 1)

    async def test_denied_and_inconsistent_preview(self):
        cases = [({PLAN: lambda _: {"content": [{"text": '{"code":403,"message":"fixture"}'}]}}, "soc_rejected", [PLAN]),
                 ({CHECK: lambda _: _reply({"taskId": PREVIEW_ID, **SCOPE, "canStart": False})}, "scope_mismatch", [PLAN, CHECK])]
        for replies, code, actions in cases:
            with self.subTest(code=code):
                fixture = Fixture(replies)
                _, _, body = await fixture.run(RANGE)
                self.assertEqual(body["completion"]["code"], code)
                self.assertIsNone(body["facts"]["findings"])
                self.assertEqual([name for name, _ in fixture.calls], actions)

    async def test_text_precision_and_structured_loss(self):
        oversized = "1234567890" * 36
        with Fixture().bind(RANGE):
            receipts = business("receipts")
            parsed = receipts.parse(f'{{"taskId":{oversized},"id":17,"total":3}}')
            self.assertEqual(parsed, {"taskId": oversized, "id": "17", "total": 3})
            self.assertIsNone(receipts.task_id(9_223_372_036_854_775_800))
        for answer in ({"content": [{"text": '{"code":200,"data":{}}'}]}, {"content": [{"text": '{}'}]}):
            fixture = Fixture({PROBE: lambda _, answer=answer: answer})
            _, _, body = await fixture.run(SINGLE)
            self.assertEqual(body["completion"]["code"], "acceptance_unknown")
            self.assertEqual([name for name, _ in fixture.calls], [PROBE])

    async def test_preview_consumed_once(self):
        fixture = Fixture()
        with fixture.bind(RANGE) as (workflow, run):
            prepared = await workflow.plan(workflow.route(RANGE), "plan")
            checked = await workflow.verify(prepared, "verify")
            token = current_run.set({key: value for key, value in run.items() if key != "asset_discovery_private"})
            try:
                self.assertEqual((await workflow.start(checked, "start"))["code"], "scope_unavailable")
            finally:
                current_run.reset(token)
            self.assertEqual((await workflow.start(checked, "start"))["taskId"], str(TASK_ID))
            self.assertEqual((await workflow.start(checked, "start"))["code"], "scope_unavailable")
        self.assertEqual([name for name, _ in fixture.calls].count(START), 1)

    async def test_unknown_start_uses_only_preview(self):
        def lost(_args):
            raise McpInvocationError("fixture", {"outcome": "unknown", "name": "TimeoutError"})

        for task, outcome in [({"id": PREVIEW_ID, "status": "preview"}, "unknown"), (_task(task_id=PREVIEW_ID), "completed")]:
            with self.subTest(outcome=outcome):
                fixture = Fixture({START: lost, OBSERVE: lambda _: _reply({"task": task, "findings": []})})
                _, _, body = await fixture.run(RANGE)
                self.assertEqual(body["completion"]["status"], outcome)
                self.assertEqual([args for name, args in fixture.calls if name == OBSERVE], [{"taskId": str(PREVIEW_ID)}])
                self.assertEqual([name for name, _ in fixture.calls].count(START), 1)
                if outcome == "completed":
                    self.assertEqual(body["taskId"], str(PREVIEW_ID))
                else:
                    self.assertNotIn("taskId", body)

    async def test_invalid_target_or_finding(self):
        wrong_ip = Fixture({PROBE: lambda _: _reply({"ip": "192.0.2.3"})})
        _, _, body = await wrong_ip.run(SINGLE)
        self.assertEqual(body["completion"]["code"], "target_mismatch")
        self.assertEqual([name for name, _ in wrong_ip.calls], [PROBE])
        excluded = Fixture({OBSERVE: lambda _: _reply({"task": _task(), "findings": [{"findingId": FINDING_ID, "ip": "192.0.2.1"}]})})
        _, _, body = await excluded.run(RANGE)
        self.assertEqual(body["completion"]["code"], "finding_mismatch")
        self.assertIsNone(body["facts"]["findings"])

    async def test_changed_connection_does_not_dispatch(self):
        fixture = Fixture()
        with fixture.bind(SINGLE) as (workflow, run):
            run["shared"]["connection_fingerprints"] = {}
            value = await workflow.probe(workflow.route(SINGLE), "probe")
        self.assertEqual(value["code"], "not_sent")
        self.assertEqual(fixture.calls, [])

    async def test_only_read_original_while_waiting(self):
        states = iter(["running", "running", "done"])
        fixture = Fixture({OBSERVE: lambda _: _reply({"task": _task(status=next(states)), "findings": []})})
        _, _, body = await fixture.run(RANGE)
        self.assertEqual(fixture.waits, [10, 10])
        self.assertTrue(body["completion"]["complete"])
        self.assertEqual([args for name, args in fixture.calls if name == OBSERVE], [{"taskId": str(TASK_ID)}] * 3)
        self.assertEqual([name for name, _ in fixture.calls].count(START), 1)

    async def test_incomplete_failed_and_unknown_task_results(self):
        cases = [(_task(doneCount=None), "incomplete_result"), (_task(status="failed"), "soc_task_failed"),
                 (_task(status="fixture-unknown"), "task_mismatch"), (_task(task_id=PREVIEW_ID), "task_mismatch")]
        for task, code in cases:
            with self.subTest(code=code):
                fixture = Fixture({OBSERVE: lambda _: _reply({"task": task})})
                _, _, body = await fixture.run(RANGE)
                self.assertEqual(body["completion"]["code"], code)
                self.assertFalse(body["completion"]["complete"])
                self.assertEqual(body["taskId"], str(TASK_ID))

    async def test_running_deadline_and_absent_original(self):
        def running(_args):
            fixture.elapsed = 25 * 60
            return _reply({"task": _task(status="running")})

        for read in (running, lambda _: {"content": [{"text": '{"code":404}'}]}):
            fixture = Fixture({OBSERVE: read})
            _, _, body = await fixture.run(RANGE)
            self.assertEqual(body["completion"]["status"], "unknown")
            self.assertEqual(body["completion"]["code"], "terminal_not_confirmed")
            self.assertEqual(body["taskId"], str(TASK_ID))
            self.assertIsNone(body["facts"]["findings"])

    def test_artifact_must_match_run(self):
        with Fixture().bind(SINGLE) as (workflow, run):
            for status in ("completed", "failed", "unknown", "incomplete"):
                with self.subTest(status=status):
                    value = {**workflow.route(SINGLE), "outcome": status}
                    result = {**workflow.result(value), "run_id": run["run_id"]}
                    artifact, = workflow.artifacts(result, CONFIG, {"runId": run["run_id"]})
                    self.assertEqual(json.loads(artifact["body"])["completion"]["status"], status)
                    self.assertNotIn("outcome", result)
                    with self.assertRaises(ValueError):
                        workflow.artifacts(result, CONFIG, {"runId": "other-run"})


async def sample():
    result = {}
    for key, value in (("range", RANGE), ("single", SINGLE)):
        _, artifact, _ = await Fixture().run(value)
        result[key] = {"ok": True, "result": {key: artifact[key] for key in ("filename", "contentType", "body")}}
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    if "--sample" in sys.argv:
        asyncio.run(sample())
    else:
        unittest.main()
