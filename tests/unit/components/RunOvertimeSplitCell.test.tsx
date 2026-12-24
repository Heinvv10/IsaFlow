import '@testing-library/jest-dom/vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { RunOvertimeSplitCell } from '@/components/payroll/RunOvertimeSplitCell';

const stretches = [
  { from: '2026-12-01', to: '2026-12-14', basic: 20000, hourlyRate: 102.56 },
  { from: '2026-12-15', to: '2026-12-31', basic: 25000, hourlyRate: 128.21 },
];

function mount(props: Partial<Parameters<typeof RunOvertimeSplitCell>[0]> = {}) {
  const onCommit = vi.fn();
  const onRefuse = vi.fn();
  render(<RunOvertimeSplitCell id="c" employeeName="Thandi Mokoena" multiplier={1.5} stretches={stretches} stored={null} quantity={null}
    amount={null} resetKey={0} onCommit={onCommit} onRefuse={onRefuse} {...props} />);
  return { onCommit, onRefuse };
}
const enter = (day: RegExp, value: string) => {
  const field = screen.getByLabelText(day);
  fireEvent.change(field, { target: { value } });
  fireEvent.blur(field);
};

describe('overtime by part of the pay period', () => {
  it('shows each part with its dates and basic, and saves only once every part has a figure', () => {
    const { onCommit, onRefuse } = mount();
    expect(screen.getByText(/basic R\s?20\D?000/)).toBeInTheDocument();
    expect(screen.getByText(/basic R\s?25\D?000/)).toBeInTheDocument();
    enter(/Mokoena, 01/, '6');
    expect(onCommit).not.toHaveBeenCalled();
    expect(onRefuse).toHaveBeenCalled();
    enter(/Mokoena, 15/, '4,5');
    expect(onCommit).toHaveBeenCalledWith(1050, [
      { from: '2026-12-01', to: '2026-12-14', basic: 20000, hours: 6 },
      { from: '2026-12-15', to: '2026-12-31', basic: 25000, hours: 4.5 },
    ]);
  });

  it('shows the total beside the stored parts, and emptying them all removes the row', () => {
    const { onCommit } = mount({ stored: [{ from: '2026-12-01', hours: 6 }, { from: '2026-12-15', hours: 4 }], quantity: 10, amount: 1692.3 });
    expect(screen.getByText(/Total 10 h, R/)).toBeInTheDocument();
    enter(/Mokoena, 01/, '');
    expect(onCommit).not.toHaveBeenCalled();
    enter(/Mokoena, 15/, '');
    expect(onCommit).toHaveBeenCalledWith(null);
  });

  it('says a stored total must be entered again, and fills nothing in for the reader', () => {
    mount({ quantity: 10, amount: 1538.4 });
    expect(screen.getByText(/stored as one total: enter the hours for each part/)).toBeInTheDocument();
    expect(screen.getByLabelText(/Mokoena, 01/)).toHaveValue('');
  });

  it('a part with no basic takes no hours', () => {
    mount({ stretches: [stretches[0]!, { from: '2026-12-15', to: '2026-12-31', basic: null, hourlyRate: null }] });
    expect(screen.getByText(/no basic salary, nothing can be priced/)).toBeInTheDocument();
    expect(screen.getAllByRole('textbox')).toHaveLength(1);
  });
});
