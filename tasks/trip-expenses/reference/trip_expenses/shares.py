def divide_expense(amount_cents, participants):
    names = sorted(participants)
    each, extra = divmod(amount_cents, len(names))
    return {name: each + int(index < extra) for index, name in enumerate(names)}
