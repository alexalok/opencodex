import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { recordDiscoveredNativeModels, resetDiscoveredNativeModelsForTests } from "../../src/codex/catalog/discovered-natives";
import { catalogProjectionKey, serializePersistedCatalog } from "../../src/server/catalog-download";
import { catalogRevisionForRoutes } from "../../src/server/management/link-child-ops-routes";
import type { OcxConfig } from "../../src/types";
import { installIsolatedCodexHome } from "../helpers/isolated-codex-home";

test("hub discoveries resolve reviewers against the complete catalog and invalidate Link revisions", async () => {
  const home = installIsolatedCodexHome("ocx-hub-reviewer-");
  const previousHome = process.env.OPENCODEX_HOME;
  process.env.OPENCODEX_HOME = home.path;
  const future = "gpt-9-reviewer-test";
  const target = "mock/persisted-reviewer";
  const existing = [{ slug: target, auto_review_model_override: "prior/reviewer", display_name: "Custom name" }];
  const catalogPath = join(home.path, "opencodex-catalog.json");
  const codexConfig = join(home.path, "config.toml");
  const config = {
    port: 10100, hostname: "127.0.0.1", runtimeRole: "hub", defaultProvider: "openai",
    providers: { openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward" },
      work: { adapter: "openai-chat", baseUrl: "http://127.0.0.1:1/v1" } },
    codexAccountPickerEnabled: true, codexAccounts: [{ id: "pool-fixture", isMain: false }],
    codexAccountNamespaces: { work: "pool-fixture" }, autoReviewOverride: { enabled: true, model: target },
  } as OcxConfig;
  try {
    resetDiscoveredNativeModelsForTests();
    recordDiscoveredNativeModels([{ slug: future, display_name: "New model", supported_in_api: true,
      supported_reasoning_levels: [], visibility: "list" }], "99.0.0");
    const persisted = JSON.stringify({ models: existing });
    writeFileSync(catalogPath, persisted);
    const revision = catalogRevisionForRoutes(config);
    async function expectReviewers(native: string, account: string) {
      const result = await serializePersistedCatalog(config);
      const { models } = JSON.parse(result.body!);
      expect(models[0]).toEqual(existing[0]);
      const reviewer = (slug: string) => models.find((row: { slug: string }) => row.slug === slug)?.auto_review_model_override;
      expect(reviewer(future)).toBe(native);
      expect(reviewer(`work/${future}`)).toBe(account);
      expect(revision.current()?.etag).toBe(result.etag);
      return result.etag;
    }
    const global = await expectReviewers(target, target);
    config.autoReviewOverride = { enabled: true, model: future };
    expect(await expectReviewers(future, future)).not.toBe(global);
    const toml = readFileSync(codexConfig, "utf8");
    writeFileSync(codexConfig, toml + `auto_review_model = "${target}"\n`);
    config.autoReviewOverride.enabled = false;
    expect(await expectReviewers(target, target)).toBe(global);
    writeFileSync(codexConfig, toml + `auto_review_model = "${future}"\n`);
    await expectReviewers(future, future);

    const provider = config.providers.work!;
    provider.autoReviewModel = target;
    await expectReviewers(future, target);
    provider.modelAliases = { [future]: "review-alias" };
    await expectReviewers(future, target);
    provider.autoReviewModelOverrides = { "review-alias": future };
    await expectReviewers(future, `work/${future}`);
    provider.modelAliases = {};
    await expectReviewers(future, target);
    const publicKey = catalogProjectionKey(config);
    provider.apiKey = "private-fixture";
    expect(catalogProjectionKey(config)).toBe(publicKey);
    // Normal convergence resolves a reviewer before omitting its disabled picker row.
    const accountModel = `work/${future}`;
    config.autoReviewOverride = { enabled: true, model: accountModel };
    config.disabledModels = [accountModel];
    config.omitDisabledNativeModels = true;
    const omitted = await serializePersistedCatalog(config);
    const rows = JSON.parse(omitted.body!).models as Array<{ slug: string; auto_review_model_override?: string }>;
    expect(rows.some(row => row.slug === accountModel)).toBe(false);
    expect(rows.find(row => row.slug === future)?.auto_review_model_override).toBe(accountModel);
    expect(revision.current()?.etag).toBe(omitted.etag);
    expect(readFileSync(catalogPath, "utf8")).toBe(persisted);
  } finally {
    resetDiscoveredNativeModelsForTests();
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
    home.restore();
  }
});
