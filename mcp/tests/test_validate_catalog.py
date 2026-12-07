"""原有 pytest 总入口继续发现数据仓的独立 Node 合同套件。"""
import os
from pathlib import Path
import subprocess


def test_native_catalog_suite():
    suite = Path(__file__).with_name("validate-catalog.test.mjs")
    subprocess.run([os.environ.get("HEP_NODE") or "node", "--test", str(suite)], check=True)
