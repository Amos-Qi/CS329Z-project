import json
from pathlib import Path
import subprocess
import sys


def test_noon_photo(tmp_path):
    source = Path(__file__).resolve().parents[1] / 'examples/noon'
    output = tmp_path / 'timeline'
    result = subprocess.run([sys.executable, '-m', 'photo_timeline', str(source), '--out', str(output)],
                            capture_output=True, text=True, timeout=15)
    assert result.returncode == 0, result.stderr
    data = json.loads((output / 'timeline.json').read_text())
    assert [day['date'] for day in data['days']] == ['2019-06-12']
    assert (output / 'photos/noon.jpg').is_file()
    assert '<img' in (output / 'index.html').read_text()
