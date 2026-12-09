import json


def read_expenses(path):
    """Load expense records and validate unique IDs and positive integer cents."""
    items = json.loads(path.read_text(encoding='utf-8'))
    if not isinstance(items, list):
        raise ValueError('Expenses must be a list')
    seen = set()
    for item in items:
        if not isinstance(item, dict) or not all(isinstance(item.get(k), str) and item[k]
                                                for k in ('id', 'activity', 'payer')):
            raise ValueError('Invalid expense record')
        if type(item.get('amount_cents')) is not int or item['amount_cents'] <= 0 or item['id'] in seen:
            raise ValueError('Expense amounts must be positive integer cents and IDs unique')
        seen.add(item['id'])
    return items
