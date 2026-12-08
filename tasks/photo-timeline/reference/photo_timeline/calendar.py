from datetime import timezone


def calendar_day(capture):
    return capture.date().isoformat()
