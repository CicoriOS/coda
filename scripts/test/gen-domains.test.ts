import { expect, test } from "bun:test";
import { checkText, render, seedsFrom } from "../gen-domains.ts";
import { fetchSiteDomains } from "../../packages/connect/src/site-domains.ts";

const domains = {
  dashboard: ["ai.cicori.com", "ai.cubegarden.cn"],
  api: ["api.cicori.com", "apia.bmpss.top", "apib.bmpss.top", "api.ai.cubegarden.cn"],
};

test("old discovery responses cannot restore expired login or API hosts", async () => {
  const fetched = await fetchSiteDomains(async () => Response.json({
    dashboard: ["ai.cnklp.cn", "*.cnklp.cn", ...domains.dashboard],
    api: ["https://AIAPI.tmp.cnklp.cn./", "cnklp.cn", ...domains.api],
  }), "https://apia.bmpss.top");
  expect(fetched).toEqual(domains);
});

test("only exact dashboard hosts become bootstrap seeds", () => {
  expect(seedsFrom(domains)).toEqual([
    "https://ai.cicori.com",
    "https://ai.cubegarden.cn",
  ]);
});

test("a wildcard is a login pattern, not a dialable origin", () => {
  expect(seedsFrom({ dashboard: ["*.apps.example", "dash.example"], api: [] })).toEqual(["https://dash.example"]);
});

test("the committed shape re-renders to the same bytes", () => {
  const text = render(seedsFrom(domains), "https://ai.cicori.com");
  expect(checkText(text)).toEqual([]);
  expect(checkText(text.replace('  "https://ai.cubegarden.cn",', '\n  "https://ai.cubegarden.cn",')))
    .toContain("file is not what it declares: regenerate it");
});

test("neither an extra HTTPS seed nor a different panel source may expand discovery authority", () => {
  const panels = seedsFrom(domains);
  expect(checkText(render([...panels, "https://other.test"], panels[0]!))).toContain("DISCOVERED_SEEDS must contain only the two fixed Chorus panels");
  expect(checkText(render(panels, "https://other.test"))).toContain("SEED_SOURCE must be a fixed Chorus panel");
});

test("a hand edit, a duplicate and a wildcard seed are rejected", () => {
  const text = render(["https://a.example", "https://b.example"], "https://a.example");
  expect(checkText(text.replace("https://b.example", "https://a.example"))).toContain("DISCOVERED_SEEDS repeats an origin");
  expect(checkText(text.replace("https://b.example", "https://*.b.example"))).toContain("wildcard cannot be a seed: https://*.b.example");
  expect(checkText(text.replace("https://b.example", "http://b.example"))).toContain("not https: http://b.example");
  expect(checkText("export const SEED_SOURCE = \"https://a.example\";\n")).toContain("DISCOVERED_SEEDS is missing");
});
