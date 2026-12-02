"""用锁定的官方 Graph 执行本组合真图；只替换回调传输，不运行 TypeScript 业务或联网。"""

import asyncio
import hashlib
import json
import os
import unittest
from importlib.metadata import version
from math import isfinite
from pathlib import Path
from unittest.mock import patch

from hep_lfx import current_run
from lfx.graph import Graph


FLOW = Path(__file__).resolve().parents[1] / 'flow.json'
MODULE = '/* isolated mock callback, not executable business code */'
DIGEST = hashlib.sha256(MODULE.encode()).hexdigest()
CALLBACK = 'http://callback.invalid'
AUTH = 'offline-fixture'

DENIED = 'INC-20260101-001001'
QUICK = 'INC-20260101-001002'
FULL = 'INC-20260101-001003'
BASIC_FAILED = 'INC-20260101-001004'
ENRICH_FAILED = 'INC-20260101-001005'
BASIC_UNKNOWN = 'INC-20260101-001006'
ENRICH_UNKNOWN = 'INC-20260101-001007'
INFER_UNKNOWN = 'INC-20260101-001008'
RULES_UNKNOWN = 'INC-20260101-001009'
UNKNOWN_AT = {BASIC_UNKNOWN: 'basic', ENRICH_UNKNOWN: 'enrich', INFER_UNKNOWN: 'infer', RULES_UNKNOWN: 'rules'}
STATUSES = {DENIED: 'not_claimed', QUICK: 'completed', FULL: 'completed',
            BASIC_FAILED: 'failed', ENRICH_FAILED: 'failed', **dict.fromkeys(UNKNOWN_AT, 'unknown')}

# 验收预期独立于回调分支实现；同名回调的节点 ID 必须能辨别实际路径。
CLAIM = (('claim', 'claim'),)
BASIC = (*CLAIM, ('basic', 'basic'))
ENRICH = (*BASIC, ('enrich', 'enrich'))
INFER = (*ENRICH, ('infer', 'infer'))
RULES = (*INFER, ('rules', 'rules'))
BASIC_WRITE = (*BASIC, ('write', 'write-basic'), ('finish', 'finish-basic'))
PATHS = {
    DENIED: (*CLAIM, ('finish', 'finish-unclaimed')),
    QUICK: BASIC_WRITE,
    FULL: (*RULES, ('write', 'write-full'), ('finish', 'finish-full')),
    BASIC_FAILED: BASIC_WRITE,
    ENRICH_FAILED: (*ENRICH, ('write', 'write-enrich'), ('finish', 'finish-enrich')),
    BASIC_UNKNOWN: (*BASIC, ('finish', 'finish-basic-unknown')),
    ENRICH_UNKNOWN: (*ENRICH, ('finish', 'finish-enrich-unknown')),
    INFER_UNKNOWN: (*INFER, ('finish', 'finish-infer-unknown')),
    RULES_UNKNOWN: (*RULES, ('finish', 'finish-rules-unknown')),
}
TERMINALS = {path[-1][1] for path in PATHS.values()}


def item_list(incidents):
    return [{'incident_id': incident} for incident in incidents]


def run_id(incident):
    return 'fixture-run-' + incident.rsplit('-', 1)[1]


def single_output(incident):
    return {'incident_id': incident, 'run_id': run_id(incident), 'status': STATUSES[incident],
            'detail': {'source': 'offline-fixture'}}


def phase_receipt(incident, phase):
    return {'phase': phase, 'incident_id': incident, 'run_id': run_id(incident),
            'claim_status': 'rejected' if incident == DENIED else 'claimed'}


class Reply:
    def __init__(self, value):
        self.value = value

    def raise_for_status(self):
        pass

    def json(self):
        return {'value': self.value}


class CallbackFixture:
    def __init__(self, incidents):
        self.incidents = incidents
        self.calls = []
        self.progress = []

    async def post(self, url, *, json, headers, **_options):
        assert url == CALLBACK
        assert headers['authorization'] == f'Bearer {AUTH}'
        node = json['node_id']
        if json['action'] == 'progress':
            self.progress.append((node, json['status']))
            return Reply(None)
        assert json['action'] == 'component', json['action']
        assert json['module_digest'] == DIGEST
        name, value = json['name'], json['input']
        self.calls.append((name, node, value))
        if name == 'prepareBatch':
            ids = value['incident_ids'] if 'incident_ids' in value else [value['incident_id']]
            return Reply({'items': item_list(ids)})
        if name == 'finishBatch':
            return Reply({'fixture': 'batch-result', 'results': value['items']})
        if name == 'claim':
            incident = value['item']['incident_id']
            assert value == {'item': {'incident_id': incident}, 'index': self.incidents.index(incident),
                             'items': item_list(self.incidents)}
            await asyncio.sleep(0)  # 若图退回并发执行，后件可在前件终态之前进入。
            return Reply(phase_receipt(incident, 'finish' if incident == DENIED else 'basic'))

        incident = value['incident_id']
        assert value == phase_receipt(incident, name), value
        if name == UNKNOWN_AT.get(incident):
            return Reply(phase_receipt(incident, 'finish'))
        if name == 'basic':
            phase = 'write' if incident in (QUICK, BASIC_FAILED) else 'enrich'
        elif name == 'enrich':
            phase = 'write' if incident == ENRICH_FAILED else 'infer'
        elif name == 'infer':
            phase = 'rules'
        elif name == 'rules':
            phase = 'write'
        elif name == 'write':
            phase = 'finish'
        elif name == 'finish':
            return Reply(single_output(incident))
        else:
            raise AssertionError(f'未预期的组件回调：{name}')
        return Reply(phase_receipt(incident, phase))


def terminals(flow):
    return [node['id'] for node in flow['data']['nodes'] if node['data']['node']['is_output']]


class NativeGraphTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        installed = version('lfx')
        if installed != '1.13.1':
            raise AssertionError(f'真图回归要求 lfx==1.13.1，当前为 {installed}')

    def setUp(self):
        self.native = json.loads(FLOW.read_text(encoding='utf-8'))
        self.batch = next(node for node in self.native['data']['nodes'] if node['id'] == 'batch')['data']
        self.template = self.batch['node']['template']
        self.body = self.template['body']['value']

    def execute_graph(self, flow, value, incidents):
        worker = CallbackFixture(incidents)

        async def execute():
            token = current_run.set({'client': worker, 'callback': CALLBACK, 'token': AUTH,
                                     'bundle': {'typescript': MODULE}, 'input': value})
            try:
                graph = Graph.from_payload(flow)
                return await asyncio.wait_for(
                    graph.arun(inputs=[{}], outputs=terminals(flow), fallback_to_env_vars=False), timeout=20)
            finally:
                current_run.reset(token)

        denied = AssertionError('真图回归禁止网络访问')
        with (patch.dict(os.environ, {'DO_NOT_TRACK': 'true'}),
              patch('socket.getaddrinfo', side_effect=denied),
              patch('socket.socket.connect', side_effect=denied),
              patch('socket.socket.connect_ex', side_effect=denied)):
            return asyncio.run(execute()), worker

    def assert_result(self, runs, node, expected):
        self.assertEqual(len(runs), 1)
        self.assertEqual(len(runs[0].outputs), 1)
        output = runs[0].outputs[0]
        self.assertIsNotNone(output)
        self.assertEqual(output.component_id, node)
        self.assertEqual(list(output.artifacts), ['result'])
        self.assertEqual(output.artifacts['result']['raw'], expected)

    def test_native_batch_and_canvas(self):
        self.assertEqual(self.native['metadata']['hep'], {'typescript': 'src/index.ts'})
        self.assertEqual(self.batch['type'], 'HepBatch')
        for field, datatype in [('body', 'NestedDict'), ('items_key', 'str'), ('concurrency', 'int')]:
            with self.subTest(field=field):
                self.assertIs(self.template[field]['show'], True)
                self.assertEqual(self.template[field]['type'], datatype)
        self.assertEqual(self.template['items_key']['value'], 'items')
        self.assertEqual(self.template['concurrency']['value'], 1)
        self.assertEqual(terminals(self.native), ['result'])
        self.assertCountEqual(terminals(self.body), TERMINALS)
        conditions = []
        for flow in (self.native, self.body):
            nodes, edges = flow['data']['nodes'], flow['data']['edges']
            self.assertEqual(len({node['id'] for node in nodes}), len(nodes))
            self.assertEqual(len({edge['target'] for edge in edges}), len(edges), '不应有条件汇合')
            for node in nodes:
                self.assertNotEqual(node['data']['type'], 'HepChild')
                self.assertTrue(all(isfinite(node['position'][axis]) for axis in ('x', 'y')))
                definition = node['data']['node']
                if definition['metadata']['kind'] == 'condition':
                    conditions.append(node['id'])
                    choices = {out['name']: out['display_name'] for out in definition['outputs']}
                    self.assertTrue(all(choices.values()))
                    self.assertEqual(len(set(choices.values())), len(choices))
                    self.assertCountEqual(
                        [edge['data']['sourceHandle']['name'] for edge in edges if edge['source'] == node['id']],
                        choices.keys())
        self.assertCountEqual(conditions, ['claim-phase', 'basic-phase', 'enrich-phase', 'infer-phase', 'rules-phase'])

    def test_each_item_has_exactly_one_native_return(self):
        for incident, path in PATHS.items():
            with self.subTest(incident=incident):
                items = item_list([incident])
                runs, worker = self.execute_graph(self.body, {'item': items[0], 'index': 0, 'items': items}, [incident])
                finish = path[-1][1]
                self.assert_result(runs, finish, single_output(incident))
                self.assertEqual([(name, node) for name, node, _ in worker.calls],
                                 [(name, f'root/{node}') for name, node in path])
                self.assertEqual([(node, state) for node, state in worker.progress if node.rsplit('/', 1)[-1] in TERMINALS],
                                 [(f'root/{finish}', 'running'), (f'root/{finish}', 'completed')])

    def assert_batch(self, value, incidents):
        runs, worker = self.execute_graph(self.native, value, incidents)
        items = [single_output(incident) for incident in incidents]
        self.assert_result(runs, 'result', {'fixture': 'batch-result', 'results': items})
        self.assertEqual(worker.calls[0], ('prepareBatch', 'root/prepare-batch', value))
        self.assertEqual(worker.calls[-1], ('finishBatch', 'root/result', {'items': items}))
        self.assertEqual([(name, node) for name, node, _ in worker.calls[1:-1]],
                         [(name, f'root/batch[{index}]/{node}') for index, incident in enumerate(incidents)
                          for name, node in PATHS[incident]])
        lifecycle = [(node, state) for node, state in worker.progress
                     if node.startswith('root/batch[') and (node.endswith('/item-input') and state == 'running'
                                                          or node.rsplit('/', 1)[-1] in TERMINALS)]
        self.assertEqual(lifecycle, [event for index, incident in enumerate(incidents) for event in (
            (f'root/batch[{index}]/item-input', 'running'),
            (f'root/batch[{index}]/{PATHS[incident][-1][1]}', 'running'),
            (f'root/batch[{index}]/{PATHS[incident][-1][1]}', 'completed'),
        )])

    def test_single_input_reaches_batch_result(self):
        self.assert_batch({'incident_id': QUICK}, [QUICK])

    def test_mixed_batch_is_serial_and_preserves_input_order(self):
        incidents = [ENRICH_FAILED, DENIED, ENRICH_UNKNOWN, FULL, BASIC_FAILED, QUICK]
        self.assert_batch({'incident_ids': incidents}, incidents)


if __name__ == '__main__':
    unittest.main()
