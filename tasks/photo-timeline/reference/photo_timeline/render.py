import html
import json
from urllib.parse import quote
from .calendar import calendar_day
from .capture import read_capture


def render(output, photos):
    """Write sorted day groups to JSON and local HTML with escaped captions."""
    days = {}
    for photo in photos:
        day = calendar_day(read_capture(photo['taken_at']))
        days.setdefault(day, []).append(photo)
    payload = {'days': []}
    lines = ['<!doctype html><meta charset="utf-8"><title>Photo timeline</title>', '<h1>Photo timeline</h1>']
    for day in sorted(days):
        group = sorted(days[day], key=lambda p: (read_capture(p['taken_at']).replace(tzinfo=None), p['path']))
        payload['days'].append({'date': day, 'photos': group})
        lines.append(f'<h2>{day}</h2>')
        for photo in group:
            src = html.escape(quote(photo['path']), quote=True)
            caption = html.escape(photo['caption'])
            timestamp = html.escape(photo['taken_at'])
            lines.append(f'<figure><img width="160" src="{src}" alt="{caption}"><figcaption>{caption} — {timestamp}</figcaption></figure>')
    output.mkdir(parents=True, exist_ok=True)
    (output / 'timeline.json').write_text(json.dumps(payload, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    (output / 'index.html').write_text('\n'.join(lines) + '\n', encoding='utf-8')
