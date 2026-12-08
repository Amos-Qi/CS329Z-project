import json


def render(output, person, memories, cache):
    """Write matching source-linked Markdown, memory JSON and the current cache."""
    output.mkdir(parents=True, exist_ok=True)
    lines = [f'# {person}', '', '## Memories', '']
    for memory in memories:
        links = ' '.join(f'[source: {path}]' for path in memory['sources'])
        lines.append(f"- {memory['text']} {links}")
    (output / 'wiki.md').write_text('\n'.join(lines) + '\n', encoding='utf-8')
    payload = {'person': person, 'memories': memories}
    (output / 'memories.json').write_text(json.dumps(payload, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    (output / '.memory-cache.json').write_text(json.dumps(cache, ensure_ascii=False, indent=2), encoding='utf-8')
