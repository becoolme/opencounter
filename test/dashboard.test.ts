import { describe, expect, it } from "vitest";
import { renderDashboard } from "../src/dashboard";

describe("dashboard", () => {
  it("ships an inline script that parses", () => {
    const html = renderDashboard("n");
    const scripts = [...html.matchAll(/<script nonce="n">([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
    expect(scripts).toHaveLength(1);
    // Compiles without running: a syntax error here would leave the page blank.
    expect(() => new Function(scripts[0]!)).not.toThrow();
    expect(scripts[0]).toContain(String.raw`^\s*[0-9]+`);
    expect(scripts[0]).toContain("Freshness monitor · ");
    const start = scripts[0]!.indexOf("function durationValue");
    const end = scripts[0]!.indexOf("\n\n/** Sets", start);
    const durationValue = new Function(`${scripts[0]!.slice(start, end)}; return durationValue`)() as (text: string) => number | null;
    expect(durationValue("5m")).toBe(300_000);
    expect(durationValue("90s")).toBe(90_000);
    expect(durationValue("300000")).toBe(300_000);
    expect(durationValue("soon")).toBeNull();
    const bumpStart = scripts[0]!.indexOf("function bumpSeen");
    const bumpEnd = scripts[0]!.indexOf("\nfunction monitorAge", bumpStart);
    const bumpSeen = new Function(`${scripts[0]!.slice(bumpStart, bumpEnd)}; return bumpSeen`)() as (row: Record<string, unknown>, ts: number) => void;
    const before = Date.now();
    const row: Record<string, unknown> = { lastSeenAt: new Date(before - 400_000).toISOString(), staleAt: new Date(before - 40_000).toISOString(), state: "stale", expectedIntervalMs: 300_000, graceMs: 60_000 };
    bumpSeen(row, before);
    expect(row.state).toBe("fresh");
    expect(Date.parse(String(row.staleAt))).toBe(before + 360_000);
    const stateStart = scripts[0]!.indexOf("function monitorStateOf");
    const stateEnd = scripts[0]!.indexOf("\nfunction monitorNum", stateStart);
    const monitorStateOf = new Function(`${scripts[0]!.slice(stateStart, stateEnd)}; return monitorStateOf`)() as (row: Record<string, unknown>, now?: number) => string;
    const sample = { lastSeenAt: new Date(before).toISOString(), staleAt: new Date(before + 360_000).toISOString(), expectedIntervalMs: 300_000, graceMs: 60_000 };
    expect(monitorStateOf(sample, before + 359_999)).toBe("fresh");
    expect(monitorStateOf(sample, before + 360_000)).toBe("stale");
  });

  it("escapes a signed-in person's name in the page", () => {
    const html = renderDashboard("n", null, { who: "</script><b>", signIn: "/in", signOut: "/out", limit: 10 });
    const script = html.match(/<script nonce="n">([\s\S]*?)<\/script>/)![1]!;
    expect(script).toContain('"who":"\\u003c/script>\\u003cb>"');
    expect(() => new Function(script)).not.toThrow();
  });
});
