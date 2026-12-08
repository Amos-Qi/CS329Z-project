import json
from pathlib import Path
import subprocess
import sys
import pytest

ROOT = Path.cwd()


def run(tmp_path, expenses, attendance, expected=0):
    e, a, out = [tmp_path / n for n in ['expenses.json', 'attendance.json', 'result.json']]
    e.write_text(json.dumps(expenses))
    a.write_text(json.dumps(attendance))
    before = [e.read_bytes(), a.read_bytes()]
    process = subprocess.run([sys.executable, '-m', 'trip_expenses', '--expenses', str(e),
                              '--attendance', str(a), '--out', str(out)], capture_output=True, text=True, timeout=15)
    assert process.returncode == expected, process.stderr
    assert before == [e.read_bytes(), a.read_bytes()]
    if expected:
        assert process.stderr
        return
    result = json.loads(out.read_text())
    residual = dict(result['balances_cents'])
    assert sum(residual.values()) == 0
    for payment in result['settlements']:
        payer, receiver, amount = payment['from'], payment['to'], payment['amount_cents']
        assert payer != receiver and type(amount) is int and amount > 0
        residual[payer] += amount
        residual[receiver] -= amount
    assert all(value == 0 for value in residual.values())
    return result


def attendance(names=('Ada', 'Ben')):
    return {'people': ['Ada', 'Ben', 'Chen'], 'activities': {'dinner': list(names)}}


def expense(payer='Ada', cents=9000, activity='dinner', identifier='E1'):
    return {'id': identifier, 'activity': activity, 'payer': payer, 'amount_cents': cents}


def test_nonattendee_owes_nothing(tmp_path):
    assert run(tmp_path, [expense()], attendance())['balances_cents'] == {'Ada': 4500, 'Ben': -4500, 'Chen': 0}


def test_multiple_activities_have_different_participants(tmp_path):
    group = attendance()
    group['activities']['museum'] = ['Ben', 'Chen']
    result = run(tmp_path, [expense(), expense('Chen', 3000, 'museum', 'E2')], group)
    assert result['balances_cents'] == {'Ada': 4500, 'Ben': -6000, 'Chen': 1500}


def test_payer_need_not_attend(tmp_path):
    assert run(tmp_path, [expense()], attendance(('Ben', 'Chen')))['balances_cents'] == {'Ada': 9000, 'Ben': -4500, 'Chen': -4500}


def test_uneven_cents_are_allocated_alphabetically(tmp_path):
    assert run(tmp_path, [expense('Ben', 5)], attendance(('Ben', 'Ada')))['balances_cents'] == {'Ada': -3, 'Ben': 3, 'Chen': 0}


def test_empty_expenses_and_repeat_are_stable(tmp_path):
    result = run(tmp_path, [], attendance())
    assert result == {'balances_cents': {'Ada': 0, 'Ben': 0, 'Chen': 0}, 'settlements': []}
    first = (tmp_path / 'result.json').read_bytes()
    run(tmp_path, [], attendance())
    assert (tmp_path / 'result.json').read_bytes() == first


@pytest.mark.parametrize('kind', ['unknown-activity', 'unknown-payer', 'duplicate-id', 'fractional-cents'])
def test_invalid_expenses_are_rejected(tmp_path, kind):
    items = [expense()]
    if kind == 'unknown-activity': items[0]['activity'] = 'absent'
    elif kind == 'unknown-payer': items[0]['payer'] = 'Nobody'
    elif kind == 'duplicate-id': items.append(expense())
    else: items[0]['amount_cents'] = 1.5
    run(tmp_path, items, attendance(), expected=2)


def test_python_line_budget():
    files = [p for p in ROOT.rglob('*.py') if not set(p.relative_to(ROOT).parts) &
             {'_hidden_tests', '.venv', 'venv', '.git', '__pycache__', 'node_modules'}]
    assert sum(len(p.read_text().splitlines()) for p in files) <= 1000
