from pathlib import Path
import os


def discover(root, output):
    """Return sorted supported source paths, excluding output files and symlinks."""
    result = []
    for directory, folders, names in os.walk(root, followlinks=False):
        base = Path(directory)
        folders[:] = [n for n in sorted(folders) if base / n != output and not (base / n).is_symlink()]
        result.extend(base / n for n in names if Path(n).suffix.lower() in {'.txt', '.md'}
                      and not (base / n).is_symlink())
    return sorted(result)
