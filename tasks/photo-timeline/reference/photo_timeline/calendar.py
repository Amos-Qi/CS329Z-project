from datetime import timezone


def calendar_day(capture):
    """Choose the calendar-day key used to group a capture timestamp."""
    return capture.date().isoformat()
