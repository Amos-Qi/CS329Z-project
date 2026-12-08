import json


def discover(root):
    """Read metadata and validate unique JPEG paths contained in the input folder."""
    photos = json.loads((root / 'photos.json').read_text(encoding='utf-8'))
    if not isinstance(photos, list):
        raise ValueError('photos.json must contain a list')
    seen = set()
    for photo in photos:
        if not isinstance(photo, dict) or not all(isinstance(photo.get(k), str) for k in ('path', 'taken_at', 'caption')):
            raise ValueError('Invalid photo record')
        path = root / photo['path']
        if path.is_symlink() or not path.resolve().is_relative_to(root) or not path.is_file():
            raise ValueError('Photo must be a file inside input')
        if photo['path'] in seen or path.suffix.lower() not in {'.jpg', '.jpeg'}:
            raise ValueError('Photo paths must be unique JPEG paths')
        if photo['path'].startswith('/') or '..' in photo['path'].split('/'):
            raise ValueError('Photo paths must be relative')
        seen.add(photo['path'])
    return photos
