import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@aqt/ui/components/alert-dialog";
import { Button } from "@aqt/ui/components/button";
import { Spinner } from "@aqt/ui/components/spinner";
import { Trash2Icon } from "lucide-react";
import { type ComponentProps, useState, type ReactElement, type ReactNode } from "react";

export const ConfirmAction = ({
  trigger,
  children,
  disabled = false,
  title,
  description,
  actionLabel,
  onConfirm,
}: {
  readonly trigger: ReactElement;
  readonly children: ReactNode;
  readonly disabled?: boolean;
  readonly title: string;
  readonly description: string;
  readonly actionLabel: string;
  readonly onConfirm: () => void;
}) => {
  const [open, setOpen] = useState(false);
  return (
    <AlertDialog open={open} onOpenChange={setOpen}>
      <AlertDialogTrigger disabled={disabled} render={trigger}>
        {children}
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle className="wrap-anywhere">{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={disabled}
            onClick={() => {
              setOpen(false);
              onConfirm();
            }}
          >
            {actionLabel}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};

/** An icon button for a table row that asks before it deletes. */
export const DeleteButton = ({
  label,
  deleting,
  ...confirm
}: Omit<ComponentProps<typeof ConfirmAction>, "trigger" | "children" | "disabled"> & {
  readonly label: string;
  readonly deleting: boolean;
}) => (
  <ConfirmAction
    trigger={<Button size="icon-xs" variant="destructive" aria-label={label} />}
    disabled={deleting}
    {...confirm}
  >
    {deleting ? <Spinner /> : <Trash2Icon />}
  </ConfirmAction>
);
