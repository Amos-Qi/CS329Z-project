def extract_memories(text):
    """Extract factual lines, removing headings, bullet prefixes and extra whitespace."""
    result = []
    for line in text.splitlines():
        line = ' '.join(line.strip().removeprefix('- ').split())
        if line and not line.startswith('#'):
            result.append(line)
    return result
