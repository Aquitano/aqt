import { type } from "arktype";

export const Rule = type({
  extractor: "string",
  version: "number",
  hosts: "string[]",
  path_regex: "string",
  "exclude_path_regex?": "string",
  query_keys: "string[]",
  dwell_ms: "number",
  recapture: "'never' | 'after_change'",
  max_bytes: "number",
});
export type Rule = typeof Rule.infer;

export const RulesResponse = type({ rules: Rule.array() }).pipe(({ rules }) => rules);

export function hostMatches(pattern: string, hostname: string): boolean {
  const host = hostname.toLowerCase();
  const wanted = pattern.toLowerCase();
  if (wanted === "*") return true;
  if (wanted.startsWith("*.")) return host.endsWith(wanted.slice(1));
  return host === wanted;
}

function pathMatches(rule: Rule, pathname: string): boolean {
  try {
    if (rule.exclude_path_regex && new RegExp(rule.exclude_path_regex).test(pathname)) return false;
    return rule.path_regex === "" || new RegExp(rule.path_regex).test(pathname);
  } catch {
    return false;
  }
}

function isWildcard(rule: Rule): boolean {
  return rule.hosts.includes("*");
}

function hostClaimed(rule: Rule, url: URL): boolean {
  return rule.hosts.some((host) => hostMatches(host, url.hostname));
}

function ruleMatches(rule: Rule, url: URL): boolean {
  return hostClaimed(rule, url) && pathMatches(rule, url.pathname);
}

// Host-specific rules are tried before any wildcard one, whatever order the
// server published them in. A host any site rule names is that rule's alone:
// its other pages are app shell, not articles, so they never fall through to
// the wildcard.
export function matchRule(rules: readonly Rule[], url: URL): Rule | undefined {
  const specific = rules.filter((rule) => !isWildcard(rule));
  if (specific.some((rule) => hostClaimed(rule, url))) {
    return specific.find((rule) => ruleMatches(rule, url));
  }
  return rules.find((rule) => isWildcard(rule) && ruleMatches(rule, url));
}
