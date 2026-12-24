import { Field, FieldLabel } from "@aqt/ui/components/field";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@aqt/ui/components/select";
import { useId, type ComponentProps, type ReactNode } from "react";

export function FormField({
  label,
  children,
}: {
  label: string;
  children: (id: string) => ReactNode;
}) {
  const id = useId();
  return (
    <Field>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      {children(id)}
    </Field>
  );
}

export interface Option<T extends string> {
  value: T;
  label: string;
}
export const plainOptions = (values: string[]): Option<string>[] =>
  values.map((value) => ({ value, label: value }));

export function Choice<T extends string>({
  label,
  options,
  onChange,
  size,
  className = "w-full min-w-0",
  id,
  ...select
}: {
  label: string;
  options: Option<T>[];
  onChange?: (value: T) => void;
  value?: T;
  defaultValue?: T;
  name?: string;
  disabled?: boolean;
  id?: string;
} & Pick<ComponentProps<typeof SelectTrigger>, "size" | "className">) {
  return (
    <Select
      items={options}
      onValueChange={(next) => {
        if (next !== null) onChange?.(next);
      }}
      {...select}
    >
      <SelectTrigger id={id} aria-label={label} size={size} className={className}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectGroup>
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectContent>
    </Select>
  );
}

/** The trimmed text of a form's named fields. */
export function formValues(form: HTMLFormElement) {
  const values = new Map<string, string>();
  for (const [name, value] of new FormData(form))
    if (typeof value === "string") values.set(name, value.trim());
  return (name: string) => values.get(name) ?? "";
}
