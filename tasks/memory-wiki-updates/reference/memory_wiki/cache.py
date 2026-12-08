import hashlib
import json


def fingerprint(text):
    return hashlib.sha256(text.encode('utf-8')).hexdigest()


def needs_refresh(relative_path, text, cache):
    return relative_path not in cache or cache[relative_path].get('digest') != fingerprint(text)


def load_cache(path):
    try:
        value = json.loads(path.read_text(encoding='utf-8'))
        return value if isinstance(value, dict) else {}
    except (OSError, ValueError):
        return {}
