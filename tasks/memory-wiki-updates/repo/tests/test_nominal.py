import json
import subprocess
import sys
from pathlib import Path


def test_nominal_wiki(tmp_path):
    source = Path(__file__).resolve().parents[1] / 'examples/notes'
    result = subprocess.run([sys.executable, '-m', 'memory_wiki', str(source), '--out', str(tmp_path / 'wiki'),
                             '--person', 'Alex Morgan'], capture_output=True, text=True, timeout=15)
    assert result.returncode == 0, result.stderr
    data = json.loads((tmp_path / 'wiki/memories.json').read_text())
    assert data['person'] == 'Alex Morgan'
    assert len(data['memories']) == 2
    assert 'Northstar Labs' in (tmp_path / 'wiki/wiki.md').read_text()
