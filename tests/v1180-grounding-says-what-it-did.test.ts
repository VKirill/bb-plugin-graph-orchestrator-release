import { describe, expect, it } from "vitest";
import { describeGrounding } from "@/src/modules/pm-room";
import { createCodeIntelRepo } from "@/src/modules/pm-room/server";

const seen = { fileCount: 12, repowiseAvailable: true, gitnexusAvailable: true, astGrepAvailable: true };

describe("what grounding says it did", () => {
  it("does not call a tool that merely answers an analysis", async () => {
    const asked: string[] = [];
    const answers = (async (_url: unknown, init: { body: string }) => {
      asked.push((JSON.parse(init.body) as { method: string }).method);
      return { ok: true, status: 200, json: async () => ({ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "search" }] } }) };
    }) as unknown as typeof fetch;
    const answer = await createCodeIntelRepo({ timeoutMs: 100, fetchFn: answers }).probeCodeIntel({ repowiseUrl: "http://a", gitnexusUrl: "http://b" });
    // Nothing but the greeting is sent, so an answer proves that the tool runs and nothing about the project.
    expect(asked).toEqual(["initialize", "initialize"]);
    expect(answer).toMatchObject({ repowiseAvailable: true, gitnexusAvailable: true });
    expect(describeGrounding(seen)).toContain("RepoWise and GitNexus answer, but were not asked about this request");
  });

  it("names each tool only for what is known about it", () => {
    expect(describeGrounding({ ...seen, gitnexusAvailable: false })).toContain("RepoWise answers, but was not asked");
    const nothing = describeGrounding({ ...seen, repowiseAvailable: false, gitnexusAvailable: false, astGrepAvailable: false });
    expect(nothing).toContain("Listed 12 files of the project");
    expect(nothing).toContain("did not answer");
    expect(nothing).not.toContain("ast-grep");
  });
});
