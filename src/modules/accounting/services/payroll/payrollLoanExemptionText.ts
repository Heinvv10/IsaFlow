/** The reasons a loan carries no fringe benefit, as the user chooses them. Pure: the pages import it too. */
export const LOAN_EXEMPTIONS = ['casual_small', 'own_studies'] as const;
export type LoanExemption = (typeof LOAN_EXEMPTIONS)[number];

export const CASUAL_LOAN_LIMIT = 3000;

export const LOAN_EXEMPTION_LABELS: Record<LoanExemption, string> = {
  casual_small: 'Casual loan up to R3 000',
  own_studies: "Employee's own studies",
};

export const LOAN_EXEMPTION_HELP: Record<LoanExemption, string> = {
  casual_small: 'A casual, short-term loan given at irregular times. Loans given regularly to all employees, or to a category of them, are not casual, even under R3 000. The employee may not owe more than R3 000 on such loans at any time.',
  own_studies: "For the employee's own studies, not a child's.",
};
