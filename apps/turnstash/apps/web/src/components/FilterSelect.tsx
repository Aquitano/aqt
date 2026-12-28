import { cn } from "cn";

import { type Option, OptionSelect } from "./OptionSelect";
import { quietControl } from "./Segmented";

const anyValue = "__any__";

/**
 * A leading "any" option clears the filter without a separate reset control.
 */
export const FilterSelect = ({
  label,
  anyLabel,
  value,
  options,
  onChange,
  className,
}: {
  readonly label: string;
  readonly anyLabel: string;
  readonly value: string | null;
  readonly options: ReadonlyArray<Option<string>>;
  readonly onChange: (value: string | null) => void;
  readonly className?: string;
}) => (
  <OptionSelect
    aria-label={label}
    className={cn("w-40 max-sm:w-full", quietControl, className)}
    options={[{ label: anyLabel, value: anyValue }, ...options]}
    value={value ?? anyValue}
    onChange={(next) => onChange(next === anyValue ? null : next)}
  />
);
