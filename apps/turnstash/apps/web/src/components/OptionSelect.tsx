import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@aqt/ui/components/select";
import type { ComponentProps } from "react";

export interface Option<V extends string> {
  readonly value: V;
  readonly label: string;
}

export const OptionSelect = <V extends string>({
  options,
  value,
  onChange,
  ...trigger
}: Omit<ComponentProps<typeof SelectTrigger>, "value" | "onChange" | "children" | "className"> & {
  readonly className?: string | undefined;
  readonly options: ReadonlyArray<Option<V>>;
  readonly value: V;
  readonly onChange: (value: V) => void;
}) => (
  <Select
    items={options}
    value={value}
    onValueChange={(next) => {
      if (next !== null) onChange(next);
    }}
  >
    <SelectTrigger size="sm" {...trigger}>
      <SelectValue />
    </SelectTrigger>
    <SelectContent>
      {options.map((option) => (
        <SelectItem key={option.value} value={option.value}>
          {option.label}
        </SelectItem>
      ))}
    </SelectContent>
  </Select>
);
