import { Field, FieldLabel } from "@aqt/ui/components/field";
import { type ComponentProps, useId } from "react";

import { OptionSelect } from "./OptionSelect";

export const LabeledSelect = <V extends string>({
  label,
  className,
  ...select
}: Omit<ComponentProps<typeof OptionSelect<V>>, "id"> & { readonly label: string }) => {
  const id = useId();
  return (
    <Field className={className}>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <OptionSelect id={id} {...select} />
    </Field>
  );
};
