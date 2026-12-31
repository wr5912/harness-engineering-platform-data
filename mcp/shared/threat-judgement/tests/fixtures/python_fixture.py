"""用锁定的 LFX Python 运行威胁研判源单测和报告夹具。"""

import copy
import json
import os
import sys
import unittest
from pathlib import Path
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[2]
PROGRAM = Path(os.environ.get("HARNESS_PROGRAM_ROOT") or ROOT.parents[4] / "harness-engineering-platform")
sys.path.insert(0, str(PROGRAM / "packages/host/hep-mcp/resources/lfx"))
import hep_lfx


INCIDENT = "INC-20261010-000001"
CONFIG = {"connections": {key: f"ai-soc-{key}" for key in ("correlate", "detect", "event", "master", "ingest", "graph")}}


def fixture_state():
    sources = {file.stem: file.read_text(encoding="utf-8") for file in ROOT.glob("*.py")}
    resources = {"report_style": (ROOT / "report.css").read_text(encoding="utf-8")}
    shared = {"fingerprints": {source: source for source in CONFIG["connections"].values()}, "allow": []}
    return {"config": CONFIG, "shared": shared, "bundle": {"modules": sources, "resources": resources}}


def evidence_fixture():
    frozen = {"unified_event_id": INCIDENT, "event_snapshot": {"judgement_target": {"claim_type": "连接核查"}},
              "enriched_context": {"graph": {"observed": {"count": 2, "destination": "192.0.2.12", "allowed": False},
                                              "classification": "样例分类"}, "asset": {"host_name": "测试资产"}}}
    snapshot = {"route": "full", "references": [
        {"ref": "R001", "source": "graph", "field": "observed.count"},
        {"ref": "R002", "source": "graph", "field": "observed.destination"},
        {"ref": "R003", "source": "asset", "field": "host_name"},
        {"ref": "R004", "source": "graph", "field": "observed.missing"},
        {"ref": "R005", "source": "graph", "field": "classification"},
        {"ref": "R006", "source": "graph", "field": "observed.allowed"},
    ], "targets": [{"ref": "T001", "ip": "192.0.2.12"}]}
    decision = {"verdict": "真实告警", "primary_result": "证据不足", "confidence_score": 0.8,
                "summary": "合成证据用于核对结论合同。", "path": [{"description": "观察到两条连接", "refs": ["R001"]}],
                "facts": [{"text": "记录中的连接计数为二。", "ref": "R001"}],
                "claims": [{"claim": "观察到两条连接记录", "refs": ["R001", "R002"], "weight": 0.8},
                           {"claim": "核对设备名称", "refs": ["R003"], "weight": 0.5}],
                "counter": [{"claim": "连接可用", "fact": "许可标记为假", "ref": "R006"}],
                "next_steps": [{"technique": "test", "technique_name": "后续核查", "description": "核查目标状态"}],
                "findings": [{"type": "周期性连接", "nature": "已确认攻击", "description": "在同一观察范围记录到两条连接。",
                              "evidence_refs": ["R001", "R002"]}]}
    return frozen, snapshot, decision


class ValidationTests(unittest.TestCase):
    def setUp(self):
        token = hep_lfx.current_run.set(fixture_state())
        self.addCleanup(hep_lfx.current_run.reset, token)
        self.refs = hep_lfx.business("references")
        self.validation = hep_lfx.business("validation")

    def test_findings_and_counter_evidence_retain_their_same_case_values(self):
        frozen, snapshot, decision = evidence_fixture()
        judgement = self.refs.restore(snapshot, {"kind": "result_v3", "decision": decision}, frozen)
        result, validation = self.validation.validate(judgement, frozen)
        self.assertEqual(validation["status"], "passed")
        self.assertEqual([row["nature"] for row in result["findings"]], ["已确认攻击"])
        self.assertIs(result["counter_evidence"][0]["value"], False)
        self.assertEqual(result["findings"][0]["evidence"][1], {"source": "graph", "field": "observed.destination", "value": "192.0.2.12"})
        self.assertEqual(result["attack_chain_speculation"]["supporting_evidence"], ["F01"])

    def test_findings_require_direct_same_claim_observations(self):
        frozen, snapshot, decision = evidence_fixture()
        cases = (
            (None, "只接受类型、性质、说明和本案证据编号"), (["R001", "R001"], "不同的冻结证据编号"),
            (["R999"], "R999.*未在本次取证登记"), (["R004"], "非空观察证据"),
            (["R001", "R003"], "同一条 claims"), (["R003"], "须直接引用于 facts"),
            (["R005"], "非空观察证据"),
        )
        for refs, message in cases:
            with self.subTest(refs=refs):
                invalid = copy.deepcopy(decision)
                if refs is None:
                    del invalid["findings"][0]["evidence_refs"]
                else:
                    invalid["findings"][0]["evidence_refs"] = refs
                with self.assertRaisesRegex(ValueError, message):
                    self.refs.restore(snapshot, {"kind": "result_v3", "decision": invalid}, frozen)
        finding = decision["findings"][0]
        for changes, message in (({"verdict": "可疑"}, "findings 与结论不符"),
                                 ({"findings": [{**finding, "type": " "}]}, "类型、说明或行为性质无效"),
                                 ({"findings": []}, "findings 与结论不符"),
                                 ({"findings": [finding, finding]}, "重复引用"),
                                 ({"facts": []}, "须直接引用于 facts")):
            with self.assertRaisesRegex(ValueError, message):
                judgement = self.refs.restore(snapshot, {"kind": "result_v3", "decision": {**decision, **changes}}, frozen)
                self.validation.validate(judgement, frozen)

        verify = lambda row, label, keys: None
        observed = {"type": "可疑连接", "nature": "可疑异常", "description": "重复连接的用途仍待核实。", "evidence": [{}]}
        confirmed = {**observed, "type": "已核实活动", "nature": "已确认攻击", "description": "经证据验证的活动。"}
        for verdict, findings in (("可疑", [observed]), ("真实告警", [confirmed, observed]), ("误报", [])):
            self.validation.validate_findings(findings, verdict, verify)
        with self.assertRaisesRegex(ValueError, "findings 与结论不符"):
            self.validation.validate_findings([observed], "误报", verify)

    def test_facts_guids_and_same_case_targets(self):
        frozen, snapshot, decision = evidence_fixture()
        guid = "{8DDE3387-BE61-6AFB-E703-000000000000}"
        fact = f"同次回执包含会话标识 {guid}。"
        decision.update(facts=[{"text": fact, "ref": "R001"}], chain_support_refs=["R002"],
                        actions=[{"target_ref": "T001", "action": "复核观测", "priority": "P2", "reason": "已取得记录"}])
        frozen["enriched_context"]["graph"]["related_hosts"] = [{"ip": "192.0.2.12"}]
        result = self.refs.restore(snapshot, {"kind": "result_v3", "decision": decision}, frozen)
        checked, _ = self.validation.validate(result, frozen)
        self.assertEqual(checked["verified_facts"][0]["fact"], fact)
        self.assertEqual(checked["attack_chain_speculation"]["supporting_evidence"], ["F02"])
        self.assertEqual(checked["recommended_actions"][0]["target"], {"ip": "192.0.2.12"})
        result["verified_facts"][0]["fact"] += "涉及 E1。"
        with self.assertRaisesRegex(ValueError, "内部实体引用"):
            self.validation.validate(result, frozen)
        for invalid, message in (({"actions": [{**decision["actions"][0], "target_ref": "T002"}]}, "T002"),
                                 ({"chain_support_refs": ["R999"]}, "R999.*未在本次取证登记")):
            with self.assertRaisesRegex(ValueError, message):
                self.refs.restore(snapshot, {"kind": "result_v3", "decision": {**decision, **invalid}}, frozen)

    def test_preview_is_bounded_without_altering_frozen_source(self):
        rows = ["离线样例" * 200] * 100
        refs = self.refs.references({"edr_detail": {"rows": rows}})
        self.assertEqual(len(refs), 10)
        self.assertTrue(all(len(entry["preview"]) <= 121 and entry["preview"].endswith("…") for entry in refs))
        self.assertEqual(rows[0], "离线样例" * 200)

    def test_terminal_references_cover_late_activity_and_resolve_after_sampling(self):
        start = {"source_record_id": "first", "observed_at": "2026-12-27T12:00:00.000Z",
                 "command_line": "inventory --all", "process_guid": "parent", "account": "operator"}
        repeat = {**start, "source_record_id": "last", "observed_at": "2026-12-27T12:10:00.000Z"}
        child = {"source_record_id": "child", "observed_at": "2026-12-27T12:05:00.000Z",
                 "command_line": "inventory --devices", "process_guid": "child", "parent_process_guid": "parent"}
        segment = {"process_activities": [repeat, *[dict(start) for _ in range(80)], child],
                   "file_operations": [{"path": "/fixture/observation", "operation": "create"}],
                   "authentication_activities": [{"account": "operator", "result": False}],
                   "network_details": [{"destination_ip": "192.0.2.14", "action": "blocked"}],
                   "other_activities": [{"result": 0}]}
        frozen, _, _ = evidence_fixture()
        scopes = frozen["enriched_context"]
        scopes["edr_detail"] = {"assets": [{"segments": [segment]}]}
        scopes["graph"]["samples"] = ["观测数据" * 320] * 100
        original = copy.deepcopy(frozen)
        refs = self.refs.references(scopes)
        terminal = [ref for ref in refs if ref["source"] == "edr_detail"]
        self.assertLessEqual(len(terminal), 10)
        fields = {ref["field"].removeprefix("assets[0].segments[0].") for ref in terminal}
        self.assertTrue({
            "process_activities[0].command_line", "process_activities[1].command_line", "process_activities[1].process_guid",
            "process_activities[81].command_line", "process_activities[81].parent_process_guid", "file_operations[0].operation",
            "authentication_activities[0].result", "network_details[0].action", "other_activities[0].result",
        }.issubset(fields), fields)
        self.assertTrue(fields.isdisjoint(f"process_activities[{index}].command_line" for index in range(2, 81)))
        response = self.refs.limit({"evidence": frozen, "evidence_references": refs, "target_references": []})
        self.assertTrue(response["evidence_sampled"])
        self.assertLessEqual(len(json.dumps(response, ensure_ascii=False, indent=2).encode()), 38_000)
        self.assertEqual(response["evidence_references"], refs)
        for ref in terminal:
            source = response["evidence"]["enriched_context"][ref["source"]]
            self.assertEqual(self.validation.resolve_evidence(source, ref["field"]), ref["preview"])
        self.assertEqual(frozen, original)


class BoundaryTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.state = fixture_state()
        token = hep_lfx.current_run.set(self.state)
        self.addCleanup(hep_lfx.current_run.reset, token)

    def test_case_bound_arguments_reject_wrong_identity_or_body(self):
        soc = hep_lfx.business("soc")
        state = {"incident_id": INCIDENT, "judgement_id": "fixture"}
        operation = lambda name, args: soc.request("correlate", name, args)
        self.assertEqual(soc.fixed_operation(operation(soc.CLAIM, {"incidentId": INCIDENT}), state)[2:], ({"incidentId": INCIDENT}, True))
        for name, args in ((soc.CLAIM, {"incidentId": "INC-20261010-000002"}), (soc.CLAIM, {"incidentId": INCIDENT, "body": {}}),
                           (soc.UPDATE, {"judgementId": "fixture", "body": []}), (soc.FAIL, {"judgementId": "other", "body": {}})):
            with self.assertRaises(ValueError):
                soc.fixed_operation(operation(name, args), state)

    async def test_read_timeout_and_one_terminal_dispatch(self):
        label = "get_graph_lm_login_sequence"

        async def soc_fixture(source, operation, _args, timeout_ms):
            self.assertEqual(timeout_ms, 125_000)
            self.assertEqual(source, "ai-soc-graph" if operation == label else "ai-soc-correlate")
            raise hep_lfx.McpInvocationError("离线私有详情", {"stage": "invocation", "status": 504})

        async def trace(*_args, **_options):
            pass

        with patch.object(hep_lfx, "invoke", soc_fixture), patch.object(hep_lfx, "progress", trace):
            soc = hep_lfx.business("soc")
            self.state["shared"]["allow"] = [label, soc.UPDATE]
            incident = {"incident_id": INCIDENT, "run_id": "run-fixture", "judgement_id": "fixture", "phase": "enrich", "writes": set()}
            result = await soc.dependency(soc.request("graph", label, {}), incident, "fixture")
            self.assertEqual(result["error_type"], "SocReadTimeout")
            self.assertEqual(incident["read_failures"][label]["status_code"], 504)
            incident["phase"] = "write"
            request = soc.request("correlate", soc.UPDATE, {"judgementId": "fixture", "body": {"runId": incident["run_id"]}})
            write = await soc.dependency(request, incident, "fixture")
            self.assertEqual(write["error_type"], "SocWriteTimeout")
            with self.assertRaisesRegex(ValueError, "仅允许回查"):
                await soc.dependency(request, incident, "fixture")


def export_fixture(mode, value):
    hep_lfx.current_run.set(fixture_state())
    if mode == "bindings":
        soc = hep_lfx.business("soc")
        return {"operations": [{"alias": alias, "method": method, "name": name, "path": path, "fields":
                                {key: soc.SCHEMA_TYPES[field] for key, field in fields.items()} if fields else None}
                               for alias, method, name, path, fields in soc.BINDINGS],
                "algorithm": hep_lfx.business("references").ALGORITHM}
    if mode == "reports":
        terminal = hep_lfx.business("terminal")
        results = []
        for item in value:
            run, analyzed = item["run"], item["analyzedAt"]
            report = terminal.fast({"route": "fast", "run": run}, analyzed) if item["mode"] == "fast" else terminal.full(run, analyzed)
            results.append({"body": report["body"], "saved": terminal.finish(report, {"status": "saved"})})
        return results
    if mode == "references":
        return hep_lfx.business("references").references(value)
    raise ValueError("未知离线夹具")


if __name__ == "__main__":
    mode = sys.argv[1]
    if mode == "tests":
        unittest.main(argv=[sys.argv[0], "-v"])
    else:
        print(json.dumps(export_fixture(mode, json.load(sys.stdin)), ensure_ascii=False))
