import { useState } from "react";

import { readStored, writeStored } from "./storage";

export const tokenTotals = [
  { value: "inOut", label: "In + out" },
  { value: "withCache", label: "With cache" },
] as const;

type TokenTotal = (typeof tokenTotals)[number]["value"];

const tokenTotalKey = "cb_token_total";

const savedTokenTotal = (): TokenTotal =>
  tokenTotals.find((total) => total.value === readStored(tokenTotalKey))?.value ?? "inOut";

/** Read on mount, so two mounted components do not see each other's changes. */
export const useTokenTotal = () => {
  const [total, setTotal] = useState(savedTokenTotal);
  const choose = (value: TokenTotal) => {
    setTotal(value);
    writeStored(tokenTotalKey, value);
  };
  return [total, choose] as const;
};
