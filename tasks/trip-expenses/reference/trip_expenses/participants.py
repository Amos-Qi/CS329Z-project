def participants_for(expense, attendance):
    """Choose the sorted participant names to charge for one expense."""
    if expense['activity'] not in attendance['activities']:
        raise ValueError('Unknown activity')
    return sorted(attendance['activities'][expense['activity']])
