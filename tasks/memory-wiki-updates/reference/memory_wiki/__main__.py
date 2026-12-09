import argparse
from pathlib import Path
from .cache import fingerprint, load_cache, needs_refresh
from .discovery import discover
from .extraction import extract_memories
from .merge import merge_memories
from .render import render


def main():
    """Run discovery, cache selection, extraction, merging and writing from CLI arguments."""
    parser = argparse.ArgumentParser(description='Build a wiki of current personal documents')
    parser.add_argument('input', type=Path)
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--person', default='User')
    args = parser.parse_args()
    root, output = args.input.resolve(), args.out.resolve()
    if not root.is_dir() or root.is_relative_to(output):
        parser.error('Input must exist; output cannot equal or contain input')
    try:
        old = load_cache(output / '.memory-cache.json')
        current, documents = {}, {}
        for path in discover(root, output):
            relative = path.relative_to(root).as_posix()
            text = path.read_text(encoding='utf-8')
            if needs_refresh(relative, text, old):
                entry = {'digest': fingerprint(text), 'memories': extract_memories(text)}
            else:
                entry = old[relative]
            current[relative] = entry
            documents[relative] = entry['memories']
        render(output, args.person, merge_memories(documents), current)
    except (OSError, ValueError, KeyError, TypeError) as error:
        parser.error(str(error))


if __name__ == '__main__':
    main()
