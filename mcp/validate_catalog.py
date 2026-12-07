#!/usr/bin/env python3
"""旧部署的 CLI 入口。现行校验实现与错误码由同目录的 TypeScript 命令提供。"""
import os
from pathlib import Path
import sys

if __name__ == "__main__":
    node = os.environ.get("HEP_NODE") or os.environ.get("HARNESS_NODE") or "node"
    os.execvp(node, [node, str(Path(__file__).with_name("validate-catalog.mts")), *sys.argv[1:]])
