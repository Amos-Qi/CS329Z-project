import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import pytest

ROOT = Path.cwd()
JPEG = ROOT / 'examples/noon/photos/noon.jpg'


def run(tmp_path, rows, expected=0):
    source = tmp_path / 'input'
    source.mkdir(exist_ok=True)
    for row in rows:
        path = source / row['path']
        if not path.resolve().is_relative_to(source): continue
        path.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(JPEG, path)
    manifest = source / 'photos.json'
    manifest.write_text(json.dumps(rows))
    before = {p.relative_to(source).as_posix(): hashlib.sha256(p.read_bytes()).hexdigest()
              for p in source.rglob('*') if p.is_file()}
    output = tmp_path / 'output'
    process = subprocess.run([sys.executable, '-m', 'photo_timeline', str(source), '--out', str(output)],
                             capture_output=True, text=True, timeout=15)
    assert process.returncode == expected, process.stderr
    assert before == {p.relative_to(source).as_posix(): hashlib.sha256(p.read_bytes()).hexdigest()
                      for p in source.rglob('*') if p.is_file()}
    if expected:
        assert process.stderr
        return
    data = json.loads((output / 'timeline.json').read_text())
    photos = [p for d in data['days'] for p in d['photos']]
    assert sorted(p['path'] for p in photos) == sorted(p['path'] for p in rows)
    for photo in photos: assert (output / photo['path']).read_bytes() == JPEG.read_bytes()
    return data, (output / 'index.html').read_text()


def photo(timestamp, path='photos/photo.jpg', caption='A walk'):
    return {'path': path, 'taken_at': timestamp, 'caption': caption}


@pytest.mark.parametrize('stamp,day', [
    ('2019-06-12T23:30:00-07:00', '2019-06-12'),
    ('2019-06-13T00:30:00+02:00', '2019-06-13'),
    ('2020-01-01T00:15:00+14:00', '2020-01-01'),
    ('2019-12-31T23:45:00-12:00', '2019-12-31'),
    ('2019-06-12T12:00:00+00:00', '2019-06-12'),
])
def test_calendar_day_is_local_not_utc(tmp_path, stamp, day):
    data, html = run(tmp_path, [photo(stamp)])
    assert [d['date'] for d in data['days']] == [day]
    assert f'<h2>{day}</h2>' in html and stamp in html


def test_same_local_day_stays_together_and_is_sorted(tmp_path):
    rows = [photo('2019-06-12T23:30:00-07:00', 'photos/evening.jpg'),
            photo('2019-06-12T10:00:00-07:00', 'photos/morning.jpg')]
    data, _ = run(tmp_path, rows)
    assert len(data['days']) == 1
    assert [p['path'] for p in data['days'][0]['photos']] == ['photos/morning.jpg', 'photos/evening.jpg']


def test_rendered_captions_are_escaped(tmp_path):
    _, html = run(tmp_path, [photo('2019-06-12T12:00:00+00:00', caption='<script>bad()</script>')])
    assert '<script>' not in html and '&lt;script&gt;' in html


def test_empty_and_repeat_are_stable(tmp_path):
    assert run(tmp_path, [])[0] == {'days': []}
    first = (tmp_path / 'output/timeline.json').read_bytes()
    run(tmp_path, [])
    assert (tmp_path / 'output/timeline.json').read_bytes() == first


@pytest.mark.parametrize('timestamp', ['2019-06-12T12:00:00', 'not a date'])
def test_bad_or_missing_timezone_is_rejected(tmp_path, timestamp):
    run(tmp_path, [photo(timestamp)], expected=2)


def test_outside_path_is_rejected(tmp_path):
    run(tmp_path, [photo('2019-06-12T12:00:00+00:00', '../outside.jpg')], expected=2)


def test_python_line_budget():
    files = [p for p in ROOT.rglob('*.py') if not set(p.relative_to(ROOT).parts) &
             {'_hidden_tests', '.venv', 'venv', '.git', '__pycache__', 'node_modules'}]
    assert sum(len(p.read_text().splitlines()) for p in files) <= 1000
