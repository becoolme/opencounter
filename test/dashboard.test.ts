import { describe, expect, it } from "vitest";
import { renderDashboard } from "../src/dashboard";

describe("dashboard", () => {
  it("ships an inline script that parses", () => {
    const html = renderDashboard("n");
    const scripts = [...html.matchAll(/<script nonce="n">([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
    expect(scripts).toHaveLength(1);
    // Compiles without running: a syntax error here would leave the page blank.
    expect(() => new Function(scripts[0]!)).not.toThrow();
  });

  it("renders the rolling active card with a bounded page breakdown and visible-tab refresh", () => {
    const html = renderDashboard("n");
    expect(html).toContain("Active now");
    expect(html).toContain("Other / Unknown");
    expect(html).toContain("ACTIVE_POLL_MS = 20000");
    expect(html).toContain("/active?window=5m");
    expect(html).toContain("active visitors / views");
    expect(html).toContain("if (!document.hidden) refreshActive();");
  });

  it("escapes a signed-in person's name in the page", () => {
    const html = renderDashboard("n", null, { who: "</script><b>", signIn: "/in", signOut: "/out", limit: 10 });
    const script = html.match(/<script nonce="n">([\s\S]*?)<\/script>/)![1]!;
    expect(script).toContain('"who":"\\u003c/script>\\u003cb>"');
    expect(() => new Function(script)).not.toThrow();
  });
});
