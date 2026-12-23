import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { gitDeliverySettingsSchema, orchestratorSettingsSchema } from "@/src/contracts/pm-schemas";

const ROOT = path.resolve(__dirname, "..");
/** They define and store a setting or show it. None of that makes it do anything. */
const KEEPS_OR_SHOWS = /pm-schemas\.ts$|settings-service\.ts$|[\\/]ui[\\/]/;

function sources(): string {
  const files = fs.readdirSync(path.join(ROOT, "src"), { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts") && !KEEPS_OR_SHOWS.test(file)).map((file) => path.join("src", file));
  return ["server.ts", ...files].map((file) => fs.readFileSync(path.join(ROOT, file), "utf8")).join("\n");
}

describe("settings", () => {
  it("are all read by the code that works, not only kept and shown", () => {
    const code = sources();
    const fields = [...Object.keys(orchestratorSettingsSchema.shape), ...Object.keys(gitDeliverySettingsSchema.shape)];
    expect(fields.filter((field) => !new RegExp(`\\b${field}\\b`).test(code))).toEqual([]);
  });
});
