def merge_memories(documents):
    """Merge equivalent wording and retain all current supporting source paths."""
    merged = {}
    for path, memories in sorted(documents.items()):
        for text in memories:
            key = ' '.join(text.casefold().split()).rstrip('.')
            if key not in merged:
                merged[key] = {'text': text, 'sources': []}
            if path not in merged[key]['sources']:
                merged[key]['sources'].append(path)
    return [merged[key] for key in sorted(merged)]
