"""使用离线回执核对 Python 策略审批合同。"""

import json
import os
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch


MCP = Path(__file__).resolve().parents[3]
PROGRAM = Path(os.environ["HARNESS_PROGRAM_ROOT"])
sys.path[:0] = [str(MCP / "compositions/policy-change/src"), str(PROGRAM / "packages/host/hep-mcp/resources/lfx")]

import policy_approval as approval
from policy_soc import object_of


ACCOUNT = "fixture-service"
KNOWN = {"id": "123", "taskNo": "PDTEST-0123", "workflowInstanceId": "workflow-test"}
EXPECTED = {"taskId": "work-item-test", "instanceId": KNOWN["workflowInstanceId"], "nodeId": "n2"}
PENDING = {**EXPECTED, "nodeType": "approval-task", "status": "PENDING", "assignee": None, "endTime": None}
RELATION = {**KNOWN, "status": "PENDING_APPROVAL", "executeAfterApproval": False, "autoState": "NONE", "executedAt": None}
APPROVED = {**RELATION, "status": "APPROVED", "approvedAt": "approved", "finishedAt": None}
NODE = {"nodeId": "n2", "nodeType": "approval-task", "nodeName": "审批", "status": "PENDING"}
WORK = {"taskId": EXPECTED["taskId"], "nodeName": "审批", "status": "PENDING", "assignee": None,
        "candidatesTruncated": False, "candidateUsers": [ACCOUNT]}
SUMMARY = {"instanceId": KNOWN["workflowInstanceId"], "initiator": ACCOUNT, "ticketTypeCode": "POLICY_DISPATCH",
           "status": "RUNNING", "currentNodeId": "n2", "activeNodes": [NODE], "currentNodes": [WORK], "handledNodes": []}


class ApprovalEvidenceTests(unittest.TestCase):
    def test_pending_requires_one_current_node_for_the_original_task(self):
        self.assertEqual(approval.pending(SUMMARY, RELATION, KNOWN, ACCOUNT), EXPECTED)
        changes = (
            {"instanceId": "other"}, {"ticketTypeCode": "OTHER_TICKET"}, {"initiator": "other"}, {"status": "COMPLETED"},
            {"activeNodes": []}, {"activeNodes": [NODE, NODE]}, {"currentNodes": [WORK, WORK]},
            {"currentNodes": [{**WORK, "assignee": "other"}]}, {"currentNodes": [{**WORK, "candidatesTruncated": True}]},
            {"currentNodes": [{**WORK, "candidateUsers": ["other"]}]}, {"handledNodes": [{"taskId": "other"}]},
        )
        for change in changes:
            with self.subTest(change=change):
                self.assertIsNone(approval.pending({**SUMMARY, **change}, RELATION, KNOWN, ACCOUNT))
        for change in ({"id": "124"}, {"workflowInstanceId": "other"}, {"executeAfterApproval": True},
                       {"autoState": "PENDING"}, {"executedAt": "done"}):
            with self.subTest(relation=change):
                self.assertIsNone(approval.pending(SUMMARY, {**RELATION, **change}, KNOWN, ACCOUNT))

    def test_work_item_requires_exact_identity_and_observed_actor(self):
        self.assertTrue(approval.matches(PENDING, EXPECTED, "PENDING", ACCOUNT))
        approved = {**PENDING, "status": "APPROVED", "assignee": ACCOUNT, "endTime": "end"}
        self.assertTrue(approval.matches(approved, EXPECTED, "APPROVED", ACCOUNT))
        for change in ({"taskId": "other"}, {"instanceId": "other"}, {"nodeId": "n3"}, {"assignee": "other"}, {"endTime": "end"}):
            with self.subTest(change=change):
                self.assertFalse(approval.matches({**PENDING, **change}, EXPECTED, "PENDING", ACCOUNT))
        self.assertFalse(approval.matches({**approved, "assignee": "other"}, EXPECTED, "APPROVED", ACCOUNT))

    def test_approved_task_requires_equal_timestamps_and_no_prior_device_run(self):
        detail = {"task": APPROVED, "deviceRuns": []}
        self.assertTrue(approval.ready(APPROVED, detail, KNOWN))
        for change in ({"status": "PENDING_APPROVAL"}, {"executeAfterApproval": True}, {"autoState": "SCHEDULED"},
                       {"executedAt": "started"}, {"id": "124"}, {"approvedAt": "other"}):
            with self.subTest(change=change):
                self.assertFalse(approval.ready({**APPROVED, **change}, detail, KNOWN))
        self.assertFalse(approval.ready(APPROVED, {**detail, "deviceRuns": [{}]}, KNOWN))
        self.assertFalse(approval.ready(APPROVED, {**detail, "task": {**APPROVED, "finishedAt": "finished"}}, KNOWN))

    def test_readback_requires_consistent_original_rule_and_device_run(self):
        identifier, device = "00000000-0000-4000-8000-000000000001", "test-device"
        proof = {"type": "opnsense-template-execution-v1", "phase": "VERIFIED", "uuid": identifier, "effectiveRule": {"enabled": "0"}}
        change = {"id": 1, "taskId": KNOWN["id"], "deviceId": device, "vendor": "opnsense", "configKind": "ACL",
                  "operation": "ADD", "status": "APPLIED", "targetExternalId": identifier, "renderedRollbackCommands": json.dumps(proof)}
        run = {"id": 2, "taskId": KNOWN["id"], "deviceId": device, "status": "SUCCESS", "channel": "opnsense-filter",
               "sshTranscript": "=== change#1 ADD ===\n[template] 配置与运行态回读通过\n"}
        detail = {"task": {"id": 123, "status": "SUCCESS", "deviceCount": 1, "changeCount": 1,
                           "successDeviceCount": 1, "failedDeviceCount": 0}, "changes": [change], "deviceRuns": [run]}
        self.assertEqual(approval.device_readback(detail, KNOWN["id"], device), {"changeId": "1", "deviceRunId": "2", "ruleUuid": identifier})
        for replacement in ({"deviceRuns": []}, {"deviceRuns": [{**run, "sshTranscript": run["sshTranscript"].replace("#1", "#2")}]},
                            {"changes": [{**change, "targetExternalId": "other"}]},
                            {"deviceRuns": [{**run, "sshTranscript": "=== change#1 ADD ===\n"}]}):
            with self.subTest(replacement=replacement):
                self.assertIsNone(approval.device_readback({**detail, **replacement}, KNOWN["id"], device))

    def test_receipt_requires_unambiguous_business_success_or_rejection(self):
        accepted, rejected = {"code": 200, "success": True}, {"code": 403, "success": False}

        def tool_text(body):
            return {"content": [{"type": "text", "text": json.dumps(body)}]}

        self.assertEqual(approval.approval_receipt(tool_text(accepted)), "accepted")
        self.assertEqual(approval.approval_receipt(tool_text(rejected)), "rejected")
        for raw in ({"code": 200}, {"code": "200", "success": True}, {"code": 500, "success": False},
                    tool_text({"code": 200, "success": False}), {**tool_text(accepted), "isError": True},
                    {**tool_text(accepted), "structuredContent": rejected}, {"content": [{"type": "text", "text": "HTTP 200"}]}):
            with self.subTest(receipt=raw):
                self.assertIsNone(approval.approval_receipt(raw))


class ConfirmedApprovalTests(unittest.IsolatedAsyncioTestCase):
    async def confirm(self, **scenario):
        sent = AsyncMock(return_value=scenario.get("receipt", {"code": 200, "success": True}),
                         side_effect=scenario.get("send_error"))
        progress = AsyncMock()

        async def read(alias, operation, args):
            if operation == "get_workflow_instance_approval_summary":
                self.assertEqual((alias, args), ("workflow", {"instanceId": EXPECTED["instanceId"]}))
                return {**SUMMARY, "currentNodes": [WORK, WORK]} if scenario.get("ambiguous") else SUMMARY
            if operation == "get_workflow_task_by_task_id":
                self.assertEqual((alias, args), ("workflow", {"taskId": EXPECTED["taskId"]}))
                if sent.await_count:
                    return {**PENDING, "status": scenario.get("status", "APPROVED"),
                            "assignee": scenario.get("actor", ACCOUNT), "endTime": "completed"}
                return {**PENDING, "instanceId": "wrong"} if scenario.get("wrong_task") else PENDING
            if operation == "get_dispatch_task_by_workflow_tracking":
                self.assertEqual((alias, args), ("ingest", {"instanceId": EXPECTED["instanceId"]}))
                if scenario.get("auto"):
                    return {**RELATION, "executeAfterApproval": True}
                return APPROVED if sent.await_count else RELATION
            self.assertEqual((alias, operation, args), ("ingest", "get_admin_dispatch_task_by_id", {"id": KNOWN["id"]}))
            return {"task": APPROVED, "deviceRuns": [{}] if scenario.get("previous_run") else []}

        state = SimpleNamespace(send=sent, object_of=object_of)
        with (
            patch.object(approval, "business", return_value=state),
            patch.object(approval, "read_policy", side_effect=read),
            patch.object(approval, "progress", progress),
        ):
            result = await approval.confirm(KNOWN["id"], RELATION, ACCOUNT, "node-fixture")
        return result, sent, progress

    async def test_a_single_approval_is_confirmed_against_the_same_work_item(self):
        result, sent, progress = await self.confirm()
        self.assertTrue(result["proceed"])
        self.assertEqual(result["task"]["id"], KNOWN["id"])
        self.assertEqual(result["approvalTaskId"], EXPECTED["taskId"])
        sent.assert_awaited_once_with("workflow", "approve_workflow_task", {
            "taskId": EXPECTED["taskId"], "body": {"comment": "策略变更编排办理原待办；策略下发任务 PDTEST-0123"},
        })
        self.assertEqual([call.kwargs["result"]["approval"] for call in progress.await_args_list], ["dispatching", "approved"])

    async def test_missing_authority_or_unbound_work_item_does_not_approve(self):
        for scenario in ({"wrong_task": True}, {"ambiguous": True}, {"auto": True}):
            with self.subTest(scenario=scenario):
                result, sent, _ = await self.confirm(**scenario)
                self.assertEqual(result["stage"], "approval-binding-unavailable")
                self.assertFalse(result["proceed"])
                sent.assert_not_awaited()

    async def test_uncertain_or_already_executed_task_stops_after_one_attempt(self):
        cases = (
            ({"send_error": RuntimeError("fixture disconnect")}, "approval-unknown"),
            ({"receipt": {"code": 200}}, "approval-unknown"),
            ({"receipt": {"code": 403, "success": False}}, "approval-rejected"),
            ({"status": "PENDING"}, "approval-not-ready"),
            ({"actor": "other"}, "approval-not-ready"),
            ({"previous_run": True}, "approval-not-ready"),
        )
        for scenario, stage in cases:
            with self.subTest(scenario=scenario):
                result, sent, _ = await self.confirm(**scenario)
                self.assertEqual(result["stage"], stage)
                self.assertFalse(result["proceed"])
                sent.assert_awaited_once()


if __name__ == "__main__":
    unittest.main()
