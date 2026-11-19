import re
import json
import sys
import subprocess

from pathlib import Path


MCP_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(MCP_ROOT))
import validate_catalog  # noqa: E402


class TestCurrentCatalog:
    def test_catalog_has_one_status_per_composition_directory(self):
        manifest = validate_catalog.build_manifest()
        assert (manifest["valid"]), manifest["errors"]
        assert (manifest["registered_count"]) == (11)
        assert (manifest["published_count"]) == (10)
        assert (manifest["draft_count"]) == (1)
        assert (manifest["unregistered_count"]) == (1)

        entries = {item["id"]: item for item in manifest["compositions"]}
        assert (entries["inspection-status"]["status"]) == ("unregistered")
        assert (entries["xx-device-policy"]["status"]) == ("draft")
        assert (entries["inspection-baseline"]["closure_digest"].startswith("sha256:"))
        assert re.search(r"^sha256:[0-9a-f]{64}$", entries["inspection-baseline"]["closure_digest"])

    def test_catalog_cli_reads_the_current_composition_sources(self):
        result = subprocess.run([sys.executable, str(MCP_ROOT / "validate_catalog.py"), "--json"],
                                check=True, capture_output=True, text=True)
        assert json.loads(result.stdout) == validate_catalog.build_manifest()
