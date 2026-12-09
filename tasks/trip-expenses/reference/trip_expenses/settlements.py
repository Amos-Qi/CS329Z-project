def make_settlements(balances):
    """Match alphabetically ordered debts and credits without modifying input balances."""
    debts = [[name, -value] for name, value in sorted(balances.items()) if value < 0]
    credits = [[name, value] for name, value in sorted(balances.items()) if value > 0]
    result = []
    i = j = 0
    while i < len(debts) and j < len(credits):
        amount = min(debts[i][1], credits[j][1])
        result.append({'from': debts[i][0], 'to': credits[j][0], 'amount_cents': amount})
        debts[i][1] -= amount
        credits[j][1] -= amount
        i += int(debts[i][1] == 0)
        j += int(credits[j][1] == 0)
    return result
