"""读取当前编排的 Python 源，只用内存夹具替代外部 SOC 回执。"""

import asyncio
import json
import os
import sys
import unittest
from pathlib import Path
from unittest.mock import patch


MCP = Path(__file__).resolve().parents[4]
PROGRAM = Path(os.environ.get("HARNESS_PROGRAM_ROOT") or MCP.parents[2] / "harness-engineering-platform")
sys.path.insert(0, str(PROGRAM / "packages/host/hep-mcp/resources/lfx"))
import hep_lfx


CONFIG = {"connections": {"master": "master", "graph": "graph", "ingest": "ingest"}}
ASSETS = [
    {"assetId": 1, "ip": "192.0.2.1", "hostname": "样机甲", "assetType": "host", "layerId": 1, "networkTier": "core", "deptId": 11},
    {"assetId": 2, "ip": "192.0.2.1", "hostname": "样机乙", "assetType": "network", "layerId": 2, "networkTier": "edge", "deptId": 12},
    {"assetId": 3, "ip": "192.0.2.3", "hostname": "样机丙", "assetType": "host", "layerId": 1, "networkTier": "core", "deptId": 11},
]
REQUIRED = {"id": 10, "name": "只读样例规则", "enabled": True, "ruleType": "REQUIRED",
            "sourceSelector": {"scope": "ASSETS", "cidrs": ["192.0.2.1"]},
            "destSelector": {"scope": "ASSETS", "cidrs": ["192.0.2.3"]}}
FORBIDDEN = {**REQUIRED, "id": 11, "ruleType": "FORBIDDEN"}
READY = {"assetId": 1, "templateId": 8, "templateScopeMatched": True, "memberCount": 1, "applicableCount": 1,
         "coverageReason": "APPLICABLE_ITEMS_PRESENT", "items": [{"itemId": 2, "applicable": True, "applicabilityReason": "MATCHED"}]}
REPORT = {"run": {"assetId": 1, "templateId": 8, "passFlag": "1"}}
UNBOUND = {**READY, "templateId": None, "templateScopeMatched": False, "memberCount": 0, "applicableCount": 0,
           "items": [], "coverageReason": "NO_TEMPLATE"}
ASSET_SCOPE = {"scope": {"assetIds": [1, 3]}}


def pinned_modules():
    files = {name: MCP / "shared" / "inspection" / f"{name}.py" for name in ("scope", "summary", "report")}
    for name in ("baseline", "reachability", "vulnerabilities", "routine", "deep"):
        files[name] = MCP / "compositions" / f"inspection-{name}" / "src" / f"{name}.py"
    return {name: path.read_text(encoding="utf-8") for name, path in files.items()}


class InspectionCase(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.calls = []
        self.run = {"config": CONFIG, "run_id": "offline-inspection", "bundle": {"modules": pinned_modules()},
                    "shared": {"assets": [{"assetId": 1, "online": "unknown"}],
                               "scope": {"count": 1, "assetIds": [1]}, "connection_fingerprints": {"master": "fixture"}}}
        token = hep_lfx.current_run.set(self.run)
        self.addCleanup(hep_lfx.current_run.reset, token)
        self.fixture = self.soc_fixture()
        invoke = patch.object(hep_lfx, "invoke", self.invoke)
        invoke.start()
        self.addCleanup(invoke.stop)
        self.scope = hep_lfx.business("scope")
        self.summary = hep_lfx.business("summary")
        self.report = hep_lfx.business("report")
        self.baseline = hep_lfx.business("baseline")
        self.reachability = hep_lfx.business("reachability")
        self.vulnerabilities = hep_lfx.business("vulnerabilities")

    async def invoke(self, connection, operation, args):
        self.calls.append((connection, operation, args))
        return self.fixture(operation, args)

    def soc_fixture(self, *, assets=ASSETS, rules=(REQUIRED, FORBIDDEN), layers=None, error=None, paged=False):
        def fixture(operation, args):
            if operation == "list_soc_asset":
                rows = assets[args["pageNum"] - 1:args["pageNum"]] if paged else assets
                return {"code": 200, "total": len(assets), "rows": rows}
            if operation == "get_soc_asset_by_asset_id":
                return {"code": 0, "data": next(asset for asset in assets if asset["assetId"] == args["assetId"])}
            if error and operation == error[0]:
                raise ValueError(error[1])
            if operation == "get_graph_compliance_rules":
                return {"code": 200, "data": list(rules)}
            if operation == "list_soc_layer" and layers is not None:
                return {"code": 200, "data": layers}
            if operation == "get_reachability_path_by_ip":
                return {"data": {"reachable": True, "verdict": "REACHABLE", "path": ["100"]}}
            if operation == "get_reachability_acl_hit":
                return {"data": {"hops": [{"deviceId": 100, "verdict": "PERMIT"}]}}
            self.fail(f"意外的内存夹具请求：{operation}")
        return fixture

    async def prepare(self, value, *, with_rules=False):
        self.run["business_state"] = {}
        return await self.scope.prepare(value, CONFIG, with_rules=with_rules)

    async def freeze_scope(self, value):
        self.run["shared"] = await self.prepare(value, with_rules=True)
        return self.run["shared"]

    def baseline_item(self, report, ready):
        return self.baseline.assess({"item": ASSETS[0], "report": {"data": report}, "readiness": {"data": ready}})


class ScopeAndRules(InspectionCase):
    async def test_ip_ambiguity_and_stable_deduplication_across_pages(self):
        self.fixture = self.soc_fixture(paged=True)
        with self.assertRaisesRegex(ValueError, "AMBIGUOUS_ASSET_IP") as caught:
            await self.prepare({"scope": {"ips": ["192.0.2.1"]}})
        payload = json.loads(str(caught.exception).partition("；")[2])
        choices = payload["ambiguities"][0]["candidates"]
        self.assertEqual([(asset["assetId"], asset["hostname"]) for asset in choices], [(1, "样机甲"), (2, "样机乙")])
        self.assertEqual(len(self.calls), 3)
        selected = await self.prepare({"scope": {"ips": ["192.0.2.1"], "assetIds": [1, 2]}})
        self.assertEqual(selected["scope"]["assetIds"], [1, 2])
        self.fixture = lambda _, args: {"total": 2, "rows": [ASSETS[0]] if args["pageNum"] == 1 else [ASSETS[0], ASSETS[2]]}
        selected = await self.prepare({"scope": {"ips": ["192.0.2.1"]}})
        self.assertEqual(selected["scope"]["assetIds"], [1])

    async def test_scope_filters_and_pagination_incomplete(self):
        self.fixture = self.soc_fixture(paged=True)
        scope = {"assetIds": [1, 2, 3], "ips": ["192.0.2.1"], "cidrs": ["192.0.2.0/24"], "assetTypes": ["host"],
                 "layerIds": ["1"], "networkTiers": ["core"], "deptIds": [10]}
        selected = (await self.prepare({"scope": scope}))["scope"]
        self.assertEqual(selected["assetIds"], [1])
        self.assertEqual(selected["requested"], scope)
        self.assertTrue(all(args["deptId"] == 10 for _, _, args in self.calls))
        self.assertEqual((await self.prepare({"scope": {"all": True}}))["scope"]["assetIds"], [1, 2, 3])
        self.fixture = self.soc_fixture(assets=[{**ASSETS[0], "ip": "2001:db8::1"}, {**ASSETS[2], "ip": "2001:db9::1"}])
        self.assertEqual((await self.prepare({"scope": {"cidrs": ["2001:db8::/32"]}}))["scope"]["assetIds"], [1])
        with self.assertRaisesRegex(ValueError, "不能与其他筛选混用"):
            await self.prepare({"scope": {"all": True, "ips": ["192.0.2.1"]}})
        with self.assertRaisesRegex(ValueError, "CIDR 无效"):
            await self.prepare({"scope": {"cidrs": ["192.0.2.1/33"]}})
        self.fixture = lambda *_: {"total": 3, "rows": [ASSETS[0]]}
        with self.assertRaisesRegex(ValueError, "未完整"):
            await self.prepare({"scope": {"all": True}})

    async def test_rule_type_selection_and_scope_change(self):
        value = {**ASSET_SCOPE, "ruleTypes": ["FORBIDDEN"]}
        snapshot = await self.freeze_scope(value)
        self.assertEqual(snapshot["scope"]["ruleTypes"], ["FORBIDDEN"])
        self.assertEqual([rule["id"] for rule in snapshot["rules"]], [11])
        self.assertEqual(self.reachability.scope(value)["ruleTypes"], ["FORBIDDEN"])
        self.assertEqual(self.reachability.mode(value), "rules")
        pair, = self.reachability.rules(value)["items"]
        self.assertEqual(pair["ruleType"], "FORBIDDEN")
        verdict = self.reachability.assess({"item": pair, "facts": {}, "policy": "permit"})
        self.assertEqual(verdict["status"], "abnormal")
        result = self.reachability.summarize({"items": [verdict]})
        reports = self.report.artifacts(result, CONFIG, {})
        self.assertIn("FORBIDDEN", reports[0]["body"])
        self.assertEqual(json.loads(reports[1]["body"])["scope"]["ruleTypes"], ["FORBIDDEN"])
        with self.assertRaisesRegex(ValueError, "快照"):
            self.reachability.scope({**value, "ruleTypes": ["REQUIRED"]})
        for types in ([], ["INVALID"], ["REQUIRED", "REQUIRED"]):
            with self.assertRaisesRegex(ValueError, "ruleTypes"):
                await self.prepare({**value, "ruleTypes": types}, with_rules=True)

    async def test_no_enabled_rule_differs_from_no_matching_pair(self):
        value = {**ASSET_SCOPE, "ruleTypes": ["REQUIRED"]}
        for rules in ([], [{**REQUIRED, "enabled": False}], [FORBIDDEN]):
            self.fixture = self.soc_fixture(rules=rules)
            with self.assertRaisesRegex(ValueError, "REACHABILITY_INPUT_REQUIRED") as caught:
                await self.freeze_scope(value)
            self.assertIn('["reachability.srcIp","reachability.dstIp"]', str(caught.exception))
        for dest in ({"scope": "ASSETS", "cidrs": ["192.0.2.24"]}, REQUIRED["sourceSelector"]):
            self.fixture = self.soc_fixture(rules=[{**REQUIRED, "destSelector": dest}])
            await self.freeze_scope(value)
            generated = self.reachability.rules(value)
            self.assertEqual(generated["items"], [])
            self.assertEqual(generated["prior"][0]["reasonCode"], "NO_MATCHING_PAIRS")
            self.assertEqual(self.reachability.summarize(generated)["status"], "completed")
        self.assertFalse(any(operation.startswith("get_reachability_") for _, operation, _ in self.calls))

    async def test_rule_receipt_failure_and_malformed_rule(self):
        for error, rules, detail in (("样例取证失败", (), "样例取证失败"), (None, [None], "规则列表包含无效记录")):
            self.fixture = self.soc_fixture(rules=rules, error=("get_graph_compliance_rules", error) if error else None)
            frozen = await self.freeze_scope(ASSET_SCOPE)
            self.assertIn(detail, frozen["rules_error"])
            self.assertEqual(self.reachability.mode(ASSET_SCOPE), "rulesError")
            result = self.reachability.summarize(self.reachability.rules_error(ASSET_SCOPE))
            self.assertEqual(result["items"][0]["status"], "failed")
            self.assertEqual(result["status"], "incomplete")
        for change in ({"sourceSelector": {"scope": "UNKNOWN"}}, {"selectorIssues": [None]}):
            self.fixture = self.soc_fixture(rules=[{**REQUIRED, **change}])
            await self.freeze_scope(ASSET_SCOPE)
            self.assertEqual(self.reachability.rules(ASSET_SCOPE)["prior"][0]["status"], "unknown")

    async def test_network_layer_evidence_and_layer_failure(self):
        rule = {**FORBIDDEN, "sourceSelector": {"scope": "ASSETS", "networkTiers": ["access"]},
                "destSelector": {"scope": "ASSETS", "networkTiers": ["core"]}}
        assets = [ASSETS[0], {**ASSETS[2], "layerId": 3, "networkTier": None}]
        layers = [{"id": 1, "code": "core", "category": "network_tier"}, {"id": 3, "code": "access", "category": "network_tier"}]
        self.fixture = self.soc_fixture(assets=assets, rules=[rule], layers=layers)
        await self.freeze_scope(ASSET_SCOPE)
        pair, = self.reachability.rules(ASSET_SCOPE)["items"]
        self.assertEqual((pair["ruleId"], pair["srcIp"], pair["dstIp"]), (11, "192.0.2.3", "192.0.2.1"))
        path = await self.reachability.path({"item": pair})
        outcome = self.reachability.assess(await self.reachability.acl(self.reachability.evidence(path)))
        self.assertEqual(outcome["status"], "abnormal")
        self.assertEqual([operation for _, operation, _ in self.calls[-3:]],
                         ["list_soc_layer", "get_reachability_path_by_ip", "get_reachability_acl_hit"])
        self.fixture = self.soc_fixture(assets=assets, rules=[rule], error=("list_soc_layer", "样例网络层读取失败"))
        await self.freeze_scope(ASSET_SCOPE)
        generated = self.reachability.rules(ASSET_SCOPE)
        self.assertEqual(generated["items"], [])
        result = self.reachability.summarize(generated)
        self.assertEqual(result["status"], "incomplete")
        item, = result["items"]
        self.assertEqual(item["reasonCode"], "NETWORK_LAYER_READ_FAILED")
        self.assertRegex(item["error"], r"master/list_soc_layer.*样例网络层读取失败")
        self.assertFalse(item["complete"])

    async def test_explicit_pair_and_required_fields(self):
        pair = {"srcIp": "192.0.2.1", "dstIp": "192.0.2.3", "mode": "MUST_PASS", "via": ["7"]}
        value = {**ASSET_SCOPE, "reachability": pair, "ruleTypes": ["REQUIRED"]}
        await self.freeze_scope(value)
        self.assertFalse(any(operation == "get_graph_compliance_rules" for _, operation, _ in self.calls))
        item, = self.reachability.explicit(value)["items"]
        facts = {"path": {"reachable": True, "verdict": "REACHABLE", "path": ["8"]}}
        self.assertEqual(self.reachability.evidence({"item": item, "facts": facts})["early"]["status"], "abnormal")
        facts["path"]["path"].insert(0, "7")
        self.assertNotIn("early", self.reachability.evidence({"item": item, "facts": facts}))
        for invalid, key in (({**pair, "via": []}, "via"), ({"srcIp": pair["srcIp"]}, "dstIp")):
            with self.assertRaisesRegex(ValueError, f'"missingFields":\\["reachability.{key}"\\]'):
                await self.freeze_scope({**value, "reachability": invalid})
        with self.assertRaisesRegex(ValueError, "REACHABILITY_RULE_TYPE_CONFLICT"):
            await self.freeze_scope({**value, "ruleTypes": ["FORBIDDEN"]})


class Completion(InspectionCase):
    def test_baseline_template_and_coverage(self):
        classify = self.baseline.classify
        missing = {key: value for key, value in UNBOUND.items() if key not in ("coverageReason", "templateId")}
        no_data = {"run": {"assetId": 1, "templateId": 8, "notCheckedReason": "NO_DATA"}}
        for report, ready, reason, status in (
            ({"run": None}, UNBOUND, "NO_TEMPLATE", "unknown"),
            ({"run": None}, {**missing, "templateId": None}, "NO_TEMPLATE", "unknown"),
            ({"run": None}, missing, "TEMPLATE_BINDING_UNVERIFIED", "unknown"),
            ({"run": {"assetId": 1, "notCheckedReason": "NO_TEMPLATE"}}, missing, "NO_TEMPLATE", "unknown"),
            (REPORT, UNBOUND, "BASELINE_EVIDENCE_CONFLICT", "unknown"),
            (no_data, READY, "NO_DATA", "unknown"),
            ({"run": None}, READY, "BASELINE_REPORT_MISSING", "unknown"),
            ({"run": None}, {**READY, "coverageReason": "NO_DATA"}, "NO_DATA", "unknown"),
            ({"run": {**REPORT["run"], "notCheckedReason": "NO_DATA"}}, READY, "BASELINE_EVIDENCE_CONFLICT", "unknown"),
            ({"run": {**no_data["run"], "templateId": 9}}, READY, "BASELINE_TEMPLATE_MISMATCH", "unknown"),
            (REPORT, READY, "BASELINE_PASSED", "normal"),
            (REPORT, {**READY, "items": []}, "INVALID_BASELINE_EVIDENCE", "unknown"),
            (REPORT, {**READY, "templateId": 9}, "BASELINE_TEMPLATE_MISMATCH", "unknown"),
            ({"run": {**REPORT["run"], "passFlag": "0"}}, READY, "BASELINE_NOT_PASSED", "abnormal"),
        ):
            with self.subTest(reason=reason, report=report, ready=ready):
                item = classify(1, report, ready)
                self.assertEqual((item["reasonCode"], item["status"]), (reason, status))
        not_applicable = {**READY, "assetType": "host", "applicableCount": 0, "coverageReason": "NO_APPLICABLE_ITEM",
                          "items": [{"itemId": 2, "applicable": False, "applicabilityReason": "ASSET_SCOPE_NOT_MATCHED"}]}
        item = classify(1, {"run": {"assetId": 1, "templateId": 8, "notCheckedReason": "NO_APPLICABLE_ITEM"}}, not_applicable)
        self.assertEqual(item["status"], "not_applicable")

    def test_baseline_distinguishes_business_unknown_and_failed_read(self):
        not_collected = {"run": {"assetId": 1, "templateId": 8, "notCheckedReason": "NO_DATA"}}
        items = [self.baseline_item({"run": None}, UNBOUND), self.baseline_item(not_collected, READY)]
        result = self.baseline.summarize({"items": items})
        self.assertEqual((result["execution_status"], result["status"]), ("unverified", "completed"))
        self.assertEqual([item["reasonCode"] for item in result["items"]], ["NO_TEMPLATE", "NO_DATA"])
        self.assertTrue(all(item["complete"] for item in result["items"]))
        failed = self.baseline.assess({"item": ASSETS[0], "report": {"data": REPORT}, "readiness": {"error": "夹具读取失败"}})
        self.assertEqual(failed["status"], "failed")
        self.assertEqual(failed["facts"]["report"], REPORT)
        self.assertEqual(self.baseline.summarize({"items": [failed]})["status"], "incomplete")

    def test_path_and_nested_completion(self):
        pair = {"srcIp": "192.0.2.1", "dstIp": "192.0.2.2", "ruleType": "REQUIRED"}
        evidence = self.reachability.evidence({"item": pair, "facts": {"path": {"reachable": True, "verdict": "REACHABLE", "path": []}}})
        item = self.reachability.assess(evidence)
        partial = self.reachability.summarize({"items": [item]})
        self.assertEqual(partial["status"], "incomplete")
        self.assertIn("证据不完整", item["message"])
        routine = hep_lfx.business("routine")
        deep = hep_lfx.business("deep")
        checks = {"status": routine.status({}), "baseline": self.baseline.summarize({"items": [self.baseline_item({"run": None}, UNBOUND)]}),
                  "reachability": self.reachability.summarize({"items": [], "prior": [{"status": "not_applicable", "reasonCode": "NO_MATCHING_PAIRS"}]})}
        full = routine.summarize(checks)
        self.assertTrue(full["complete"])
        vuln = {"kind": "vulnerabilities", "status": "completed", "items": [{"status": "normal"}]}
        self.assertTrue(deep.summarize({"routine": full, "vulnerabilities": vuln})["complete"])
        for child in ({**full, "status": "incomplete"}, routine.summarize({**checks, "reachability": partial}),
                      routine.summarize({**checks, "reachability": {**partial, "status": "completed"}}),
                      routine.summarize({key: val for key, val in checks.items() if key != "reachability"})):
            self.assertFalse(deep.summarize({"routine": child, "vulnerabilities": vuln})["complete"])
        missing = deep.summarize({})
        self.assertEqual(missing["status"], "incomplete")
        self.assertEqual(missing["checks"]["vulnerabilities"]["error"], "缺少漏洞检查结果")


class Provenance(InspectionCase):
    def test_run_identity_connections_and_unknown_count(self):
        check = self.summary.summarize("status", [{"assetId": 1, "status": "unknown"}])
        deep = hep_lfx.business("deep")
        routine = hep_lfx.business("routine")
        for result in (deep.summarize({"routine": {"checks": {"status": check}}, "vulnerabilities": check}),
                       routine.summarize({"status": check, "baseline": check, "reachability": check})):
            self.assertEqual(result["run_id"], "offline-inspection")
            self.assertEqual(result["execution_status"], "completed")
            self.assertEqual(result["status"], "incomplete")
            self.assertNotIn("items", result)
            self.assertEqual([item["connectionId"] for item in result["source"]["connections"]], list(CONFIG["connections"].values()))
        for normal, abnormal, unknown in ((11, 1, 5), (10, 1, 6)):
            items = [{"status": label} for label, count in (("normal", normal), ("abnormal", abnormal), ("unknown", unknown))
                     for _ in range(count)]
            result = self.summary.summarize("status", items)
            self.assertEqual(len(result["items"]), 17)
            self.assertEqual(result["counts"]["normal"] + result["counts"]["abnormal"], 17 - unknown)
            self.assertEqual(result["counts"]["failed"], 0)
            self.assertEqual(result["status"], "incomplete")

    async def test_empty_children_retain_host_receipts_in_json_and_html(self):
        def fixture(operation, args):
            if operation == "get_soc_asset_registration_children":
                return {"data": {"total": 1, "rows": [{"assetId": 2, "hostAssetId": 1}]}}
            self.assertEqual(operation, "get_soc_asset_vulnerabilities")
            return {"code": 0, "rows": []}
        self.fixture = fixture
        children = await self.vulnerabilities.children({"item": ASSETS[0]})
        sources = await asyncio.gather(*(self.vulnerabilities.observations({"item": item}) for item in children["items"]))
        item = self.vulnerabilities.assess({**children, "items": sources})
        self.assertEqual(item["message"], "没有漏洞")
        self.assertEqual(item["findings"], [])
        self.assertEqual([(e["assetId"], e.get("hostAssetId"), e["records"]) for e in item["sources"]], [(1, None, 0), (2, 1, 0)])
        result = self.vulnerabilities.summarize({"items": [item]})
        html, details, _ = self.report.artifacts(result, CONFIG, {})
        self.assertIn("hostAssetId", html["body"])
        self.assertIn("没有漏洞", html["body"])
        self.assertEqual(json.loads(details["body"])["items"][0]["sources"], item["sources"])

    def test_reject_unbound_source(self):
        value = {"asset": ASSETS[0], "items": [{"assetId": 2, "records": []}], "errors": []}
        result = self.vulnerabilities.assess(value)
        self.assertEqual(result["status"], "failed")
        self.assertFalse(result["sources"])
        self.assertIn("归属不一致", result["errors"][0])


class SocContract(InspectionCase):
    def test_soc_online_status_is_authoritative(self):
        for label, verdict in (("offline", "abnormal"), ("online", "normal"), ("unknown", "unknown")):
            item = self.summary.classify_status({"online": label, "lastSeenAt": None,
                                                "stateEvidence": {"online": "unknown", "evaluatedAt": "invalid", "signals": []}})
            self.assertEqual(item["status"], verdict)
            self.assertEqual(item["facts"]["online"], label)
        self.assertEqual(self.summary.classify_status({})["status"], "unknown")

    def test_business_response_and_transport_failure_are_distinct(self):
        with self.assertRaisesRegex(ValueError, "上游 MCP 工具执行失败") as caught:
            self.scope.decode_receipt({"isError": True, "content": [{"type": "text", "text": '{"code":401,"msg":"API Key 无效 apiKey=fixture-secret"}'}]})
        self.assertIn("code", str(caught.exception))
        self.assertIn("已脱敏", str(caught.exception))
        self.assertNotIn("fixture-secret", str(caught.exception))
        failure = hep_lfx.McpInvocationError("MCP 操作未取得可核对的执行回执", {"stage": "invocation", "status": 400})
        self.assertIn("MCP调度状态=400", self.scope.read_error(failure))
        self.assertNotIn("上游HTTP状态=400", self.scope.read_error(failure))

    async def test_vulnerability_response_cannot_turn_an_error_into_an_empty_receipt(self):
        def unavailable(*_args):
            raise RuntimeError("夹具暂时不可用")
        fixtures = {
            "empty": lambda *_: {"code": 200, "rows": []},
            "findings": lambda *_: {"rows": [{"cveId": "CVE-fixture"}]},
            "network": unavailable,
            "missing_list": lambda *_: {"code": 200, "data": None},
            "malformed_row": lambda *_: {"data": [None]},
            "incomplete": lambda *_: {"rows": []},
        }
        for name, fixture in fixtures.items():
            with self.subTest(name=name):
                self.run["business_state"] = {}
                self.fixture = fixture
                observation = await self.vulnerabilities.observations({"item": ASSETS[0]})
                errors = ["子资产分页不完整"] if name == "incomplete" else []
                item = self.vulnerabilities.assess({"asset": ASSETS[0], "errors": errors, "items": [observation]})
                expected = {"empty": "normal", "findings": "abnormal"}.get(name, "failed")
                self.assertEqual(item["status"], expected)
                result = self.vulnerabilities.summarize({"items": [item]})
                self.assertEqual(result["complete"], name in ("empty", "findings"))
                self.assertEqual(item["message"] == "没有漏洞", name == "empty")


if __name__ == "__main__":
    unittest.main()
