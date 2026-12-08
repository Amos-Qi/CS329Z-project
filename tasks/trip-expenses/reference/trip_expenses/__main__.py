import argparse
import json
from pathlib import Path
from .attendance import read_attendance
from .expenses import read_expenses
from .balances import calculate_balances
from .settlements import make_settlements


def main():
    """Load inputs, calculate balances and settlements, and write JSON from CLI arguments."""
    parser = argparse.ArgumentParser(description='Split trip expenses by activity attendance')
    parser.add_argument('--expenses', type=Path, required=True)
    parser.add_argument('--attendance', type=Path, required=True)
    parser.add_argument('--out', type=Path, required=True)
    args = parser.parse_args()
    try:
        balances = calculate_balances(read_expenses(args.expenses), read_attendance(args.attendance))
        payload = {'balances_cents': balances, 'settlements': make_settlements(balances)}
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(json.dumps(payload, indent=2) + '\n', encoding='utf-8')
    except (OSError, ValueError, KeyError, TypeError) as error:
        parser.error(str(error))


if __name__ == '__main__':
    main()
