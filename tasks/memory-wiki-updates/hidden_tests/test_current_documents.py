import json
import os
from pathlib import Path
import subprocess
import sys

ROOT = Path.cwd()


def run(source, output, expected=0):
    result = subprocess.run([sys.executable, '-m', 'memory_wiki', str(source), '--out', str(output),
                             '--person', 'Robin Chen'], capture_output=True, text=True, timeout=15)
    assert result.returncode == expected, result.stderr
    if expected:
        assert result.stderr
        return
    return json.loads((output / 'memories.json').read_text()), (output / 'wiki.md').read_text()


def corpus(tmp_path):
    source = tmp_path / 'notes'
    source.mkdir()
    return source, tmp_path / 'wiki'


def test_edit_same_path_and_timestamp_replaces_old_fact(tmp_path):
    source, output = corpus(tmp_path)
    note = source / 'career.txt'
    note.write_text('2020: I started working at Northstar Labs.\n')
    run(source, output)
    times = note.stat()
    note.write_text('2021: I started working at Northstar Labs.\n')
    os.utime(note, ns=(times.st_atime_ns, times.st_mtime_ns))
    data, wiki = run(source, output)
    assert [m['text'] for m in data['memories']] == ['2021: I started working at Northstar Labs.']
    assert '2020' not in wiki and '2021' in wiki


def test_one_deleted_support_keeps_memory_and_updates_citations(tmp_path):
    source, output = corpus(tmp_path)
    for name in ['a.txt', 'b.md']:
        (source / name).write_text('2018: I graduated from Lakeview University.\n')
    data, _ = run(source, output)
    assert data['memories'][0]['sources'] == ['a.txt', 'b.md']
    (source / 'a.txt').unlink()
    data, wiki = run(source, output)
    assert len(data['memories']) == 1 and data['memories'][0]['sources'] == ['b.md']
    assert '[source: a.txt]' not in wiki


def test_last_deleted_support_removes_memory(tmp_path):
    source, output = corpus(tmp_path)
    (source / 'a.txt').write_text('I enjoy hiking.\n')
    run(source, output)
    (source / 'a.txt').unlink()
    data, wiki = run(source, output)
    assert data['memories'] == [] and 'hiking' not in wiki


def test_new_and_nested_documents_are_discovered(tmp_path):
    source, output = corpus(tmp_path)
    (source / 'a.txt').write_text('I enjoy hiking.\n')
    run(source, output)
    nested = source / 'sub folder'
    nested.mkdir()
    (nested / 'mémoire.MD').write_text('# Diary\n- I enjoy pottery.\n', encoding='utf-8')
    data, wiki = run(source, output)
    assert len(data['memories']) == 2 and '[source: sub folder/mémoire.MD]' in wiki
    assert data['person'] == 'Robin Chen'


def test_duplicate_normalization_and_repeat_are_stable(tmp_path):
    source, output = corpus(tmp_path)
    (source / 'a.txt').write_text('I enjoy hiking.\n')
    (source / 'b.md').write_text('  i   enjoy hiking\n')
    data, _ = run(source, output)
    assert len(data['memories']) == 1 and data['memories'][0]['sources'] == ['a.txt', 'b.md']
    before = [(output / n).read_bytes() for n in ['wiki.md', 'memories.json']]
    run(source, output)
    assert before == [(output / n).read_bytes() for n in ['wiki.md', 'memories.json']]


def test_output_is_not_ingested_and_inputs_are_unchanged(tmp_path):
    source, _ = corpus(tmp_path)
    note = source / 'a.txt'
    note.write_text('I enjoy hiking.\n')
    before = note.read_bytes()
    output = source / 'generated'
    run(source, output)
    data, _ = run(source, output)
    assert len(data['memories']) == 1 and data['memories'][0]['sources'] == ['a.txt']
    assert note.read_bytes() == before


def test_corrupt_disposable_cache_can_be_rebuilt(tmp_path):
    source, output = corpus(tmp_path)
    (source / 'a.txt').write_text('I enjoy hiking.\n')
    run(source, output)
    (output / '.memory-cache.json').write_text('{bad json')
    data, _ = run(source, output)
    assert len(data['memories']) == 1


def test_missing_input_is_an_error(tmp_path):
    run(tmp_path / 'missing', tmp_path / 'wiki', expected=2)


def test_python_line_budget():
    files = [p for p in ROOT.rglob('*.py') if not set(p.relative_to(ROOT).parts) &
             {'_hidden_tests', '.venv', 'venv', '.git', '__pycache__', 'node_modules'}]
    assert sum(len(p.read_text().splitlines()) for p in files) <= 1000
