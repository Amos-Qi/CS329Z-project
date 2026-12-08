import hashlib
import json


def fingerprint(text):
    """Return the SHA-256 fingerprint of UTF-8 document text."""
    return hashlib.sha256(text.encode('utf-8')).hexdigest()


def needs_refresh(relative_path, text, cache):
    """Decide whether a source document needs extraction instead of cache reuse."""
    return relative_path not in cache or cache[relative_path].get('digest') != fingerprint(text)


def load_cache(path):
    """Read a cache mapping, treating unreadable or invalid cache data as empty."""
    try:
        value = json.loads(path.read_text(encoding='utf-8'))
        return value if isinstance(value, dict) else {}
    except (OSError, ValueError):
        return {}
