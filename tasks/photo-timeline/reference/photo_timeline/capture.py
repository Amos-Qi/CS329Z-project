from datetime import datetime


def read_capture(timestamp):
    value = datetime.fromisoformat(timestamp)
    if value.tzinfo is None or value.utcoffset() is None:
        raise ValueError('Capture timestamps require an explicit UTC offset')
    return value
