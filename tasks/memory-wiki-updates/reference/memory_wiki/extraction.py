def extract_memories(text):
    result = []
    for line in text.splitlines():
        line = ' '.join(line.strip().removeprefix('- ').split())
        if line and not line.startswith('#'):
            result.append(line)
    return result
