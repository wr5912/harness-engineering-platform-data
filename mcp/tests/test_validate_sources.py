import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import validate_sources


class CurrentSourceInputsTest(unittest.TestCase):
    def test_generated_dependencies_and_test_fixtures_are_not_current_inputs(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            business, data = root / "business", root / "data"
            business.mkdir()
            (business / "manifest.yaml").write_text("agents:\n- agent_id: sample\n")

            def git(*args):
                return subprocess.check_output([
                    "git", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false",
                    "-C", str(business), *args,
                ], text=True, stderr=subprocess.PIPE).strip()

            git("init", "-b", "main")
            git("config", "user.name", "Fixture")
            git("config", "user.email", "fixture@example.invalid")
            git("add", ".")
            git("commit", "-m", "business source")
            commit = git("rev-parse", "HEAD")
            for name in ("config", "registry/agents", "mcp", "evolution/runs", "evolution/evidence", "evolution/decisions"):
                (data / name).mkdir(parents=True, exist_ok=True)
            (data / "registry/agents/sample.yaml").write_text(json.dumps({
                "agent_id": "sample", "source_ref": f"business:sample@{commit}", "source_commit": commit,
            }))
            for name in (".local/build-cache", "node_modules/dependency", ".venv", "__pycache__", "tests/fixtures"):
                folder = data / "mcp" / name
                folder.mkdir(parents=True)
                (folder / "plugin.js").write_text('const fixture = "experiment:old";\n')
            result = validate_sources.validate(data, business)
            self.assertTrue(result["valid"], result["errors"])

            current = data / "mcp/compositions/current/config.json"
            current.parent.mkdir(parents=True)
            current.write_text('{"source": "experiment:old"}\n')
            result = validate_sources.validate(data, business)
            self.assertFalse(result["valid"])
            self.assertEqual(result["errors"], [f"当前 data 输入仍引用旧来源: {current}"])


if __name__ == "__main__":
    unittest.main()
