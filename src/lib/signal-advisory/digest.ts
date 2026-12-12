import type { SignalAdvisory } from "./types.ts";

// Keep the individual SMTP timestamps used by manual-delay-001 until its exclusive end.
export const DIGEST_FROM = Date.parse("2027-03-01T00:00:00Z");

export function digestKey(version: string, time: string, direction: string) {
  return [version, Date.parse(time), direction].join("|");
}

export function deliveryGroups(advisories: readonly SignalAdvisory[]) {
  const groups = new Map<string, SignalAdvisory[]>();
  for (const a of advisories) {
    const key = Date.parse(a.signalTime) >= DIGEST_FROM
      ? JSON.stringify([a.recipient, digestKey(a.strategyVersion, a.signalTime, a.direction)])
      : a.signalId;
    const group = groups.get(key);
    if (group) group.push(a);
    else groups.set(key, [a]);
  }
  return [...groups.values()];
}
