import json


def read_attendance(path):
    """Load a unique trip roster and nonempty lists of known activity attendees."""
    data = json.loads(path.read_text(encoding='utf-8'))
    if not isinstance(data, dict):
        raise ValueError('Attendance must be an object')
    people, activities = data.get('people'), data.get('activities')
    if not isinstance(people, list) or not people or not all(isinstance(p, str) and p for p in people):
        raise ValueError('People must be nonempty unique names')
    if len(set(people)) != len(people) or not isinstance(activities, dict):
        raise ValueError('Invalid people or activities')
    for activity, names in activities.items():
        if not activity or not isinstance(names, list) or not names or not all(isinstance(n, str) for n in names):
            raise ValueError('Invalid activity attendance')
        if len(set(names)) != len(names) or not set(names) <= set(people):
            raise ValueError('Attendees must be unique trip members')
    return data
