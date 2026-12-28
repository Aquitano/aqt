import { Button } from "@aqt/ui/components/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@aqt/ui/components/table";
import { cn } from "cn";
import { Predicate } from "effect";
import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";
import { useState } from "react";
import type { ComponentProps, ReactNode } from "react";

// Phones keep the identifying column and the figure that matters. Columns marked secondary hide
// there instead of pushing the table sideways. From sm up the container stops scrolling, so
// headers can stick below the page header.
export const TableFrame = ({ className, ...props }: ComponentProps<typeof Table>) => (
  <div className="min-w-0 sm:*:data-[slot=table-container]:overflow-visible">
    <Table
      className={cn(
        "[&_a]:underline-offset-2 [&_a]:outline-none [&_a]:hover:underline [&_a]:hover:decoration-primary [&_a]:focus-visible:underline [&_tbody_tr]:hover:bg-muted/40",
        className,
      )}
      {...props}
    />
  </div>
);

interface CellProps {
  readonly primary?: boolean | undefined;
  readonly numeric?: boolean | undefined;
  readonly secondary?: boolean | undefined;
}

export const Th = ({
  numeric,
  secondary,
  className,
  ...props
}: ComponentProps<typeof TableHead> & CellProps) => (
  <TableHead
    className={cn(
      "h-auto bg-card px-2 pt-2 pb-2 text-xs font-medium text-muted-foreground first:pl-0 last:pr-0 sm:sticky sm:top-12 sm:z-1",
      numeric === true && "text-right",
      secondary === true && "max-sm:hidden",
      className,
    )}
    {...props}
  />
);

export const Td = ({
  primary,
  numeric,
  secondary,
  className,
  ...props
}: ComponentProps<typeof TableCell> & CellProps) => (
  <TableCell
    className={cn(
      "px-2 py-2 first:pl-0 last:pr-0",
      primary === true && "w-[42%] max-w-0 truncate max-sm:w-full",
      numeric === true && "text-right",
      secondary === true && "max-sm:hidden",
      className,
    )}
    {...props}
  />
);

type Comparable = string | number | null;

interface ColumnProps<A> extends CellProps {
  readonly header: string;
  readonly headerTitle?: string;
  readonly headerClassName?: string;
  readonly className?: string;
  readonly title?: (row: A) => string | undefined;
}

/** Either any cell, or a number that is formatted, aligned right and sortable. */
export type Column<A> = ColumnProps<A> &
  (
    | {
        readonly render: (row: A) => ReactNode;
        readonly sortBy?: (row: A) => Comparable;
        readonly value?: never;
      }
    | {
        readonly value: (row: A) => number | null;
        readonly format: (value: number) => string;
      }
  );

const contentOf = <A,>(column: Column<A>, row: A): ReactNode => {
  if (column.value === undefined) return column.render(row);
  const value = column.value(row);
  return value === null ? null : column.format(value);
};

const sortKeyOf = <A,>(column: Column<A>) =>
  column.value === undefined ? column.sortBy : column.value;

const isNumeric = <A,>(column: Column<A>) => column.numeric ?? column.value !== undefined;

const compare = (a: Comparable, b: Comparable): number => {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return Predicate.isNumber(a) && Predicate.isNumber(b)
    ? a - b
    : String(a).localeCompare(String(b));
};

const collapsedRows = 8;

export const useCollapse = <A,>(rows: ReadonlyArray<A>) => {
  const [expanded, setExpanded] = useState(false);
  const collapsed = !expanded && rows.length > collapsedRows + 2;
  return {
    shown: collapsed ? rows.slice(0, collapsedRows) : rows,
    toggle: (collapsed || expanded) && (
      <div className="flex items-center gap-2 pt-2">
        <Button size="xs" variant="ghost" onClick={() => setExpanded(!expanded)}>
          {expanded ? "Show fewer" : `Show all ${rows.length}`}
        </Button>
      </div>
    ),
  };
};

export const DataTable = <A,>({
  rows,
  columns,
  rowKey,
  rowClassName,
  sortedBy,
  collapsible = false,
  className,
}: {
  readonly rows: ReadonlyArray<A>;
  readonly columns: ReadonlyArray<Column<A> | false>;
  readonly rowKey: (row: A) => string;
  readonly rowClassName?: (row: A) => string | undefined;
  /** Header of the column that sorts the rows at first, highest first. Makes headers sort on click. */
  readonly sortedBy?: string;
  readonly collapsible?: boolean;
  readonly className?: string;
}) => {
  const [sort, setSort] = useState({ header: sortedBy, descending: true });
  const shownColumns = columns.filter((column) => column !== false);
  const sortColumn = shownColumns.find((column) => column.header === sort.header);
  const sortBy = sortColumn && sortKeyOf(sortColumn);
  const sorted =
    sortBy === undefined
      ? rows
      : rows.toSorted((a, b) => (sort.descending ? -1 : 1) * compare(sortBy(a), sortBy(b)));
  const collapse = useCollapse(sorted);
  const SortIcon = sort.descending ? ChevronDownIcon : ChevronUpIcon;
  return (
    <>
      <TableFrame className={className}>
        <TableHeader>
          <TableRow>
            {shownColumns.map((column) => {
              const { header } = column;
              const active = sort.header === header;
              const sortable = sortedBy !== undefined && sortKeyOf(column) !== undefined;
              return (
                <Th
                  key={header}
                  numeric={isNumeric(column)}
                  secondary={column.secondary}
                  title={column.headerTitle}
                  className={column.headerClassName}
                  aria-sort={
                    !sortable
                      ? undefined
                      : !active
                        ? "none"
                        : sort.descending
                          ? "descending"
                          : "ascending"
                  }
                >
                  {sortable ? (
                    <button
                      type="button"
                      className={cn(
                        "inline-flex cursor-pointer items-center gap-1 rounded-sm outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50",
                        active && "text-foreground",
                      )}
                      onClick={() => setSort({ header, descending: !active || !sort.descending })}
                    >
                      {header}
                      {active && <SortIcon className="size-3" />}
                    </button>
                  ) : (
                    header
                  )}
                </Th>
              );
            })}
          </TableRow>
        </TableHeader>
        <TableBody>
          {(collapsible ? collapse.shown : sorted).map((row) => (
            <TableRow key={rowKey(row)} className={rowClassName?.(row)}>
              {shownColumns.map((column) => (
                <Td
                  key={column.header}
                  primary={column.primary}
                  numeric={isNumeric(column)}
                  secondary={column.secondary}
                  className={column.className}
                  title={column.title?.(row)}
                >
                  {contentOf(column, row)}
                </Td>
              ))}
            </TableRow>
          ))}
        </TableBody>
      </TableFrame>
      {collapsible && collapse.toggle}
    </>
  );
};
