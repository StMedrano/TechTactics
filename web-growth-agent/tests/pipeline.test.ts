import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { approveLead, qualifyAll, setLeadStage } from "../src/pipeline.js";
import { LeadStore } from "../src/store.js";
import type { Lead } from "../src/types.js";

async function storeWith(lead: Lead): Promise<LeadStore> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "wga-"));
  const store = new LeadStore(path.join(directory, "leads.json"));
  await store.upsert(lead);
  return store;
}

function demoLead(approved = false): Lead {
  return {
    id: "lead1",
    source: "fixture",
    businessName: "Demo Business",
    discoveredAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    stage: approved ? "approved" : "demo_ready",
    approvedForOutreach: approved,
    salesAssets: {
      generatedAt: "2026-01-01T00:00:00.000Z",
      businessSummary: "Summary",
      outreachDraft: "Reviewed draft",
      proposalMarkdown: "# Proposal",
      demoHeadline: "Demo",
      demoSubheadline: "Sub",
      demoServices: ["One", "Two", "Three"],
      recommendedPackage: "Launch"
    },
    approvedOutreachGeneratedAt: approved ? "2026-01-01T00:00:00.000Z" : undefined,
    notes: []
  };
}

describe("human approval gate", () => {
  it("approves a demo-ready lead explicitly", async () => {
    const store = await storeWith(demoLead());
    const lead = await approveLead("lead1", store);
    expect(lead.stage).toBe("approved");
    expect(lead.approvedForOutreach).toBe(true);
    expect(lead.approvedOutreachGeneratedAt).toBe(lead.salesAssets?.generatedAt);
  });

  it("does not allow contacted without approval", async () => {
    const lead = demoLead();
    lead.stage = "approved";
    lead.approvedForOutreach = false;
    const store = await storeWith(lead);
    await expect(setLeadStage("lead1", "contacted", store)).rejects.toThrow(/approval/i);
  });

  it("allows contacted after approval", async () => {
    const store = await storeWith(demoLead(true));
    const lead = await setLeadStage("lead1", "contacted", store);
    expect(lead.stage).toBe("contacted");
  });
});

describe("batch qualification", () => {
  function auditedLead(): Lead {
    return {
      ...demoLead(),
      stage: "audited",
      salesAssets: undefined,
      score: { total: 55, items: [], calculatedAt: "2026-01-01T00:00:00.000Z" }
    };
  }

  it("qualifies an eligible audited lead", async () => {
    const store = await storeWith(auditedLead());
    const qualified = await qualifyAll(35, store);
    expect(qualified.map(({ id, stage }) => ({ id, stage }))).toEqual([{ id: "lead1", stage: "qualified" }]);
  });

  it("does not reopen a lead marked lost after the batch snapshot", async () => {
    const store = await storeWith(auditedLead());
    const originalUpdate = store.update.bind(store);
    let lostAt: string | undefined;
    vi.spyOn(store, "update").mockImplementationOnce(async (id, updater) => {
      const lost = await originalUpdate(id, (lead) => ({ ...lead, stage: "lost" }));
      lostAt = lost.updatedAt;
      return originalUpdate(id, updater);
    });
    await expect(qualifyAll(35, store)).resolves.toEqual([]);
    expect(await store.get("lead1")).toMatchObject({ stage: "lost", updatedAt: lostAt });
  });

  it("uses the latest score when an audit changes after the batch snapshot", async () => {
    const store = await storeWith(auditedLead());
    const originalUpdate = store.update.bind(store);
    vi.spyOn(store, "update").mockImplementationOnce(async (id, updater) => {
      await originalUpdate(id, (lead) => ({ ...lead, score: { ...lead.score!, total: 12 } }));
      return originalUpdate(id, updater);
    });
    await expect(qualifyAll(35, store)).resolves.toEqual([]);
    expect(await store.get("lead1")).toMatchObject({ stage: "audited", score: { total: 12 } });
  });
});
