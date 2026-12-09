import json
from pathlib import Path
import subprocess
import sys


def test_all_attend(tmp_path):
    root = Path(__file__).resolve().parents[1] / 'examples/all-attend'
    output = tmp_path / 'result.json'
    result = subprocess.run([sys.executable, '-m', 'trip_expenses', '--expenses', str(root / 'expenses.json'),
                             '--attendance', str(root / 'attendance.json'), '--out', str(output)],
                            capture_output=True, text=True, timeout=15)
    assert result.returncode == 0, result.stderr
    assert json.loads(output.read_text())['balances_cents'] == {'Ada': 6000, 'Ben': -3000, 'Chen': -3000}
