def participants_for(expense, attendance):
    if expense['activity'] not in attendance['activities']:
        raise ValueError('Unknown activity')
    return sorted(attendance['activities'][expense['activity']])
