# Trip expense splitter

Build from scratch using Python 3.11+ and the standard library. Tests use pytest.

```
python -m trip_expenses --expenses expenses.json --attendance attendance.json --out result.json
python -m pytest -q
```

## Inputs

Expenses are a JSON list, e.g.:
`[{"id":"E1","activity":"dinner","payer":"Ada","amount_cents":9000}]`.

Attendance is `{"people":["Ada","Ben","Chen"],"activities":{"dinner":["Ada","Ben"]}}`.
All money is integer cents. People have unique names; each activity has a nonempty, unique list
of known attendees. Each expense ID is unique, its payer is a known trip member, its activity
exists and its amount is a positive integer. Reject invalid inputs with exit 2 and an explanation.

## Rules

- Split each expense equally among that activity's attendees. Being on the trip does not mean
  attending every activity. A payer can pay on behalf of others without attending the activity.
- For uneven cents, assign one extra cent to the first people in alphabetic order until all cents
  are allocated. Never use floating-point currency or lose a cent.
- A balance is paid minus allocated share: positive means the person should receive money;
  negative means they owe money. Include every person, including people with balance zero.
- Write JSON `{"balances_cents":{"Ada":4500,"Ben":-4500,"Chen":0},"settlements":[
  {"from":"Ben","to":"Ada","amount_cents":4500}]}`. Any stable settlement sequence that exactly
  clears all balances is valid. Do not create zero payments or payments to oneself.
- Multiple activities and repeated payers are supported. Empty expenses produce all-zero balances.
  Rerunning unchanged inputs produces identical output bytes. Input files must stay unchanged.
- Preserve supplied tests and examples. Keep submitted Python, including tests, under 1,000
  physical lines. No browser UI, authentication, external services or database is needed.

`examples/all-attend/` is the nominal example. `examples/dinner/` illustrates the attendance rule:
Ada pays $90 for Ada and Ben only. Ben owes Ada $45; Chen owes nothing.
