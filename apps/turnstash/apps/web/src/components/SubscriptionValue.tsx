import { providerLabels } from "@aqt/turnstash-api";
import type { PlanCost, ProviderId, SubscriptionValue } from "@aqt/turnstash-api";
import { TableBody, TableHeader, TableRow } from "@aqt/ui/components/table";

import { moneyList, usd } from "../format";
import { TableFrame, Td, Th } from "./DataTable";
import { Section } from "./Section";
import { Share, shareOf } from "./Share";

// API rates are in USD and the archive keeps no exchange rates, so only a USD plan has a value to compare.
const usdOnly = (costs: ReadonlyArray<PlanCost>): number | null => {
  const [cost, ...others] = costs;
  return cost?.currency === "USD" && others.length === 0 ? cost.amount : null;
};

export const SubscriptionValueTable = ({
  rows,
  expired,
}: {
  readonly rows: ReadonlyArray<SubscriptionValue>;
  readonly expired?: ReadonlyMap<ProviderId, ReadonlyArray<PlanCost> | null> | undefined;
}) => {
  const expiredText = ({ provider }: SubscriptionValue) => {
    const value = expired?.get(provider);
    return value === null ? "Unknown" : moneyList(value ?? []);
  };
  const showExpired = rows.some((row) => expiredText(row) !== "");
  const totalApi = rows.reduce((sum, row) => sum + row.apiUsd, 0);
  return (
    <Section
      title="Subscription value"
      note="API-equivalent spend against plan cost for this period"
    >
      <TableFrame>
        <TableHeader>
          <TableRow>
            <Th>Provider</Th>
            <Th numeric>Plan cost</Th>
            <Th numeric>API-equivalent</Th>
            <Th numeric secondary>
              Value
            </Th>
            <Th numeric secondary>
              Saved
            </Th>
            {showExpired && (
              <Th numeric secondary>
                Expired unused
              </Th>
            )}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => {
            const planUsd = usdOnly(row.planCosts);
            return (
              <TableRow key={row.provider}>
                <Td primary>
                  <Share
                    label={providerLabels[row.provider]}
                    sub={row.plans.join(", ")}
                    share={shareOf(row.apiUsd, totalApi)}
                  />
                </Td>
                <Td numeric>{moneyList(row.planCosts)}</Td>
                <Td numeric>{usd(row.apiUsd)}</Td>
                {planUsd === null ? (
                  <Td numeric secondary colSpan={2} className="text-xs text-muted-foreground">
                    plan not billed in USD
                  </Td>
                ) : (
                  <>
                    <Td numeric secondary>
                      {planUsd > 0 ? `${(row.apiUsd / planUsd).toFixed(1)}x` : ""}
                    </Td>
                    <Td numeric secondary>
                      {usd(row.apiUsd - planUsd)}
                    </Td>
                  </>
                )}
                {showExpired && (
                  <Td numeric secondary>
                    {expiredText(row)}
                  </Td>
                )}
              </TableRow>
            );
          })}
        </TableBody>
      </TableFrame>
    </Section>
  );
};
