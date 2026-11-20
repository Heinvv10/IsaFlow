/**
 * DecimalInput - a bare numeric cell for line grids (quantity, unit price, rate). It keeps what the person typed as
 * text, so clearing the field leaves it empty instead of snapping back to "0" (#1654: `value={0}` plus
 * `Number('')` kept a leading zero in front of every typed amount), and it selects the text on focus so typing
 * replaces a 0. The parent gets a number: an empty field is 0, as before.
 */
import * as React from 'react';

type NativeProps = Omit<React.InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'type'>;

export interface DecimalInputProps extends NativeProps {
  value: number;
  onValueChange: (n: number) => void;
}

const parse = (text: string): number => (text.trim() === '' ? 0 : Number(text));

export function DecimalInput({ value, onValueChange, onFocus, ...rest }: DecimalInputProps) {
  const [draft, setDraft] = React.useState<string>(String(value));
  // An outside change (a reprice, a different line in this cell) wins; our own echo does not disturb the draft.
  React.useEffect(() => {
    setDraft((d) => (parse(d) === value && (d !== '' || value === 0) ? d : String(value)));
  }, [value]);
  return (
    <input
      {...rest}
      type="number"
      inputMode="decimal"
      value={draft}
      onFocus={(e) => { e.currentTarget.select(); onFocus?.(e); }}
      onChange={(e) => {
        const text = e.target.value;
        setDraft(text);
        const n = parse(text);
        if (Number.isFinite(n)) onValueChange(n);
      }}
    />
  );
}
