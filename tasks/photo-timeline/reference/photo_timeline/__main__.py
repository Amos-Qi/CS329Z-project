import argparse
from pathlib import Path
from .capture import read_capture
from .discovery import discover
from .render import render
from .thumbnails import copy_previews


def main():
    """Validate CLI paths and timestamps, copy photos and render the timeline."""
    parser = argparse.ArgumentParser(description='Group photos by their local capture dates')
    parser.add_argument('input', type=Path)
    parser.add_argument('--out', type=Path, required=True)
    args = parser.parse_args()
    root, output = args.input.resolve(), args.out.resolve()
    if not root.is_dir() or root.is_relative_to(output) or output.is_relative_to(root):
        parser.error('Input and output must be separate existing-source directories')
    try:
        photos = discover(root)
        for photo in photos:
            read_capture(photo['taken_at'])
        copy_previews(root, output, photos)
        render(output, photos)
    except (OSError, ValueError, KeyError, TypeError) as error:
        parser.error(str(error))


if __name__ == '__main__':
    main()
