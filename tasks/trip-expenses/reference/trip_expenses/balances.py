from .participants import participants_for
from .shares import divide_expense


def calculate_balances(expenses, attendance):
    """Credit each payer and subtract the selected participants' allocated shares."""
    balances = {name: 0 for name in sorted(attendance['people'])}
    for expense in expenses:
        if expense['payer'] not in balances:
            raise ValueError('Unknown payer')
        names = participants_for(expense, attendance)
        shares = divide_expense(expense['amount_cents'], names)
        balances[expense['payer']] += expense['amount_cents']
        for person, amount in shares.items():
            balances[person] -= amount
    return balances
