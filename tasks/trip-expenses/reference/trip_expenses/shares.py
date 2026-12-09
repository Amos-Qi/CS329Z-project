def divide_expense(amount_cents, participants):
    """Divide integer cents among supplied names, assigning remainders alphabetically."""
    names = sorted(participants)
    each, extra = divmod(amount_cents, len(names))
    return {name: each + int(index < extra) for index, name in enumerate(names)}
