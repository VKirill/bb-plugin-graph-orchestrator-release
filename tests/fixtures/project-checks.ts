import { type DeclaredChecks, findProjectChecks } from "@/src/modules/execution-pool";

/** What a project declares that has only this package.json, as the machine would answer. */
export function checksOf(packageJson: string | null): Omit<DeclaredChecks, "definitions" | "relied"> & { elsewhere: string[] } {
  const texts = new Map(packageJson === null ? [] : [["package.json", packageJson] as const]);
  const { checks, notChecked, problem } = findProjectChecks({ files: [...texts.keys()], texts, environmentOf: () => null });
  return { checks, notChecked, problem, elsewhere: [] };
}
