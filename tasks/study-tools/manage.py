"""Prepare and verify synthetic five-minute design-diagnosis tasks. No model calls."""
import argparse
import importlib.util
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

TASKS = Path(__file__).resolve().parents[1]
IDS = ('memory-wiki-updates', 'trip-expenses', 'photo-timeline')


def load(task_id):
    if task_id not in IDS:
        raise ValueError('Unknown study task')
    task = TASKS / task_id
    key = json.loads((task / 'study/researcher-key.json').read_text())
    plan = json.loads((task / 'study/plan.json').read_text())
    assert key['faulty_module'] in {m['id'] for m in plan['modules']}
    assert key['mutation']['file'] in key['module_files'][key['faulty_module']]
    return task, key, plan


def text_plan(plan):
    lines = [plan['tree']['goal'], '']
    modules = {m['id']: m for m in plan['modules']}
    def visit(node, depth=0):
        lines.append('  ' * depth + node['id'] + ': ' + node['goal'])
        module = modules.get(node['id'])
        if module:
            lines.append('  ' * (depth + 1) + module['instructions'])
            lines.append('  ' * (depth + 1) + 'Prerequisites: ' + (', '.join(module['dependsOn']) or 'none'))
            lines.append('  ' * (depth + 1) + 'Checks: ' + '; '.join(module['validation']))
        for child in node.get('children', []):
            visit(child, depth + 1)
    visit(plan['tree'])
    return '\n'.join(lines) + '\n'


def apply_condition(task_id, workspace, condition):
    task, key, plan = load(task_id)
    shutil.copytree(task / 'repo', workspace, ignore=shutil.ignore_patterns('__pycache__', '.pytest_cache', '.venv'))
    if condition != 'starter':
        shutil.copytree(task / 'reference', workspace, dirs_exist_ok=True,
                        ignore=shutil.ignore_patterns('__pycache__', '.pytest_cache'))
    if condition == 'seeded':
        mutation = key['mutation']
        path = workspace / mutation['file']
        text = path.read_text()
        assert text.count(mutation['old']) == 1
        path.write_text(text.replace(mutation['old'], mutation['new']))
    elif condition == 'reference':
        for module in plan['modules']:
            if module['id'] == key['faulty_module']:
                module['instructions'] = key['correct_design']
        def revise(node):
            if node.get('id') == key['faulty_module']:
                node['description'] = key['correct_design']
            for child in node.get('children', []):
                revise(child)
        revise(plan['tree'])
    return task, key, plan


def command(workspace, *args):
    result = subprocess.run([sys.executable, '-m', *args], cwd=workspace,
                            capture_output=True, text=True, timeout=20)
    if result.returncode:
        raise RuntimeError(result.stdout + result.stderr)


def reproduce(task_id, workspace, destination):
    destination.mkdir(parents=True, exist_ok=False)
    source, output = destination / 'input', destination / 'output'
    if task_id == 'memory-wiki-updates':
        shutil.copytree(workspace / 'examples/notes', source)
        command(workspace, 'memory_wiki', str(source), '--out', str(output), '--person', 'Alex Morgan')
        (destination / 'before.md').write_bytes((output / 'wiki.md').read_bytes())
        note = source / 'career.txt'
        note.write_text(note.read_text().replace('2020', '2021'))
        command(workspace, 'memory_wiki', str(source), '--out', str(output), '--person', 'Alex Morgan')
        wiki = (output / 'wiki.md').read_text()
        observed = '2020' in wiki and '2021' not in wiki
        details = 'Read input/career.txt, before.md and output/wiki.md. The source year was corrected between runs.'
    elif task_id == 'trip-expenses':
        shutil.copytree(workspace / 'examples/dinner', source)
        command(workspace, 'trip_expenses', '--expenses', str(source / 'expenses.json'),
                '--attendance', str(source / 'attendance.json'), '--out', str(destination / 'result.json'))
        result = json.loads((destination / 'result.json').read_text())
        observed = result['balances_cents']['Chen'] == -3000
        details = 'Read input/expenses.json, input/attendance.json and result.json. Positive balances receive money; negative balances owe money.'
    else:
        shutil.copytree(workspace / 'examples/evening', source)
        command(workspace, 'photo_timeline', str(source), '--out', str(output))
        result = json.loads((output / 'timeline.json').read_text())
        observed = any(d['date'] == '2019-06-13' for d in result['days'])
        details = 'Open output/index.html and compare the date headings with the recorded timestamps. UTC is seven hours ahead of the photo location; grouping must use the location\'s date.'
    participant = json.loads((TASKS / task_id / 'study/participant.json').read_text())
    text = f"# {participant['prompt']}\n\n{details}\n\n{participant['question']}\n\n"
    text += 'You have five minutes. Identify the module and explain its design decision. You do not need to edit code.\n'
    (destination / 'participant.md').write_text(text, encoding='utf-8')
    return observed


def verify():
    spec = importlib.util.spec_from_file_location('study_grader', TASKS / 'grade.py')
    grader = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(grader)
    for task_id in IDS:
        with tempfile.TemporaryDirectory(prefix='vcm-study-check-') as tmp:
            root = Path(tmp)
            for condition in ('starter', 'reference', 'seeded'):
                workspace = root / condition
                task, key, plan = apply_condition(task_id, workspace, condition)
                result = grader.grade(task, workspace)
                hidden = result['hidden']
                assert result['ok'] == (condition == 'reference'), result
                if condition != 'starter':
                    assert result['visible']['passed'] == 1 and result['visible']['failed'] == 0, result
                    assert hidden['errors'] == 0, result
                    symptom = reproduce(task_id, workspace, root / f'{condition}-demo')
                    assert symptom == (condition == 'seeded'), (task_id, condition)
                if condition == 'seeded':
                    differences = [p.relative_to(task / 'reference').as_posix()
                                   for p in (task / 'reference').rglob('*.py')
                                   if p.read_bytes() != (workspace / p.relative_to(task / 'reference')).read_bytes()]
                    assert differences == [key['mutation']['file']], differences
                print(f"{task_id} {condition}: reward={int(result['ok'])}; "
                      f"visible {result['visible']['passed']}/1; acceptance {hidden['passed']}/"
                      f"{hidden['passed'] + hidden['failed'] + hidden['errors']}", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest='action', required=True)
    sub.add_parser('verify')
    prepare = sub.add_parser('prepare')
    prepare.add_argument('task', choices=IDS)
    prepare.add_argument('--out', type=Path, required=True)
    prepare.add_argument('--condition', choices=('seeded', 'reference'), default='seeded')
    demo = sub.add_parser('reproduce')
    demo.add_argument('task', choices=IDS)
    demo.add_argument('--workspace', type=Path, required=True)
    demo.add_argument('--out', type=Path, required=True)
    args = parser.parse_args()
    if args.action == 'verify':
        verify()
    elif args.action == 'prepare':
        out = args.out.resolve()
        out.mkdir(parents=True, exist_ok=False)
        _, _, plan = apply_condition(args.task, out / 'workspace', args.condition)
        (out / 'plan.json').write_text(json.dumps(plan, indent=2) + '\n')
        reproduce(args.task, out / 'workspace', out / 'participant')
        (out / 'participant/plan.txt').write_text(text_plan(plan))
        print(f'Prepared {args.condition} implementation: {out}')
    else:
        reproduce(args.task, args.workspace.resolve(), args.out.resolve())
        print(f'Participant files: {args.out}')


if __name__ == '__main__':
    main()
