"""使用锁定的官方 Graph 装载实际 flow，替换回调传输，无网络或业务请求。"""

import asyncio
import hashlib
import json
import unittest
from pathlib import Path

from hep_lfx import current_run
from lfx.graph import Graph


PACKAGE = (Path(__file__).resolve().parents[2] / "compositions" / "threat-judgement-report")
MODULE = '/* offline graph callback */'
INPUT = {'incident_id': 'INC-20260101-000000', 'judgement_id': 'fixture-record'}
TERMINALS = ['report-result', 'blocked-result']


class CallbackFixture:
    def __init__(self, branch, read_failed):
        self.branch = branch
        self.read_failed = read_failed
        self.calls = []
        self.progress = []

    async def post(self, url, *, json, headers, **_options):
        assert url == 'http://callback.invalid'
        assert headers['authorization'] == 'Bearer offline-fixture'
        node = json['node_id']
        if json['action'] == 'progress':
            self.progress.append((node, json['status']))
            return Reply(None)
        assert json['action'] == 'component'
        assert json['module_digest'] == hashlib.sha256(MODULE.encode()).hexdigest()
        name, value = json['name'], json['input']
        self.calls.append((name, node, value))
        if name == 'verify':
            return Reply({'branch': self.branch})
        if name == 'readReport':
            return Reply({'terminal': 'read'})
        assert name == 'result'
        return Reply({'status': 'blocked' if self.branch == 'blocked' else 'failed' if self.read_failed else 'completed'})


class Reply:
    def __init__(self, value):
        self.value = value

    def raise_for_status(self):
        pass

    def json(self):
        return {'value': self.value}


class NativeGraphTest(unittest.TestCase):
    def setUp(self):
        self.native = json.loads((PACKAGE / 'flow.json').read_text(encoding='utf-8'))

    def execute_branch(self, branch, read_failed=False):
        self.assertEqual([node['id'] for node in self.native['data']['nodes'] if node['data']['node'].get('is_output')], TERMINALS)
        worker = CallbackFixture(branch, read_failed)

        async def execute():
            token = current_run.set({'bundle': {'typescript': MODULE}, 'input': INPUT, 'client': worker,
                                     'callback': 'http://callback.invalid', 'token': 'offline-fixture'})
            try:
                graph = Graph.from_payload(self.native)
                return await graph.arun(inputs=[{}], outputs=TERMINALS, fallback_to_env_vars=False)
            finally:
                current_run.reset(token)

        runs = asyncio.run(execute())
        matched = branch == 'matched'
        terminal = 'root/report-result' if matched else 'root/blocked-result'
        self.assertEqual(len(runs), 1)
        self.assertEqual(len(runs[0].outputs), 1)
        self.assertEqual([(node, status) for node, status in worker.progress if node.split('/')[-1] in TERMINALS],
                         [(terminal, 'running'), (terminal, 'completed')])
        self.assertEqual(worker.calls, [('verify', 'root/verify', INPUT), *(
            [('readReport', 'root/read-report', {'branch': 'matched'}), ('result', terminal, {'terminal': 'read'})]
            if matched else [('result', terminal, {'branch': 'blocked'})])])
        self.assertEqual(runs[0].outputs[0].artifacts['result']['raw'],
                         {'status': 'blocked' if not matched else 'failed' if read_failed else 'completed'})

    def test_matched_only_reads_same_branch(self):
        self.execute_branch('matched')

    def test_blocked_never_builds_report(self):
        self.execute_branch('blocked')

    def test_report_read_failure_reaches_single_terminal(self):
        self.execute_branch('matched', read_failed=True)


if __name__ == '__main__':
    unittest.main()
