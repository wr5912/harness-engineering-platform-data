"""LFX 冻结包只允许引用本组合源码。由一处同步七个只读组合，历史版本保持不变。"""
import argparse
import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1] / "compositions"
IDS = ("inspection-baseline", "inspection-reachability", "inspection-vulnerabilities",
       "inspection-routine", "inspection-deep", "troubleshooting-device-offline",
       "troubleshooting-business-access")
METHOD = """ async def build_results(self):
  from hep_lfx import business
  return await business("delivery").run(super().build_results)
"""


CHILD = """ async def build(self):
  from hep_lfx import business
  return await business("delivery").child(super().build, self._id)
"""


def wire(flow):
    for node in flow["data"]["nodes"]:
        template = node["data"]["node"]["template"]
        code = template["code"]["value"]
        if METHOD not in code:
            if "def build_results(" in code:
                raise ValueError(node["id"])
            template["code"]["value"] = code.rstrip() + "\n" + METHOD
        if node["data"]["type"] == "HepBatch":
            wire(template["body"]["value"])
        if node["data"]["type"] == "HepChild":
            if CHILD not in template["code"]["value"]:
                template["code"]["value"] += CHILD
            child = template["composition_id"]["value"]
            version = json.loads((ROOT / child / "composition.json").read_text())["publishedVersionId"]
            template["version_id"]["value"] = version


def sync(write):
    stale = []
    for name in IDS:
        root = ROOT / name
        path = root / "flow.json"
        flow = json.loads(path.read_text())
        hep = flow["metadata"]["hep"]
        assert hep["typescript"] == "src/index.ts"
        hep.setdefault("modules", {})["delivery"] = f"compositions/{name}/src/delivery.py"
        wire(flow)
        files = {path: json.dumps(flow, indent=2, ensure_ascii=False) + "\n"}
        entries = ["delivery.py", "delivery.ts"]
        if name.startswith("troubleshooting-"):
            entries.append("check-failure.ts")
        for entry in entries:
            files[root / "src" / entry] = (HERE / entry).read_text()
        for target, content in files.items():
            if not target.exists() or target.read_text() != content:
                if write:
                    target.write_text(content)
                else:
                    stale.append(str(target.relative_to(ROOT)))
    if stale:
        raise SystemExit("请先同步组合回传逻辑及固定子版本 " + ", ".join(stale))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--write", action="store_true")
    sync(parser.parse_args().write)
