/** What git refuses in the name of a branch. Null when the name can be used. */
export function branchNameProblem(name: string, maxLength: number): string | null {
  if (name === "") return "Название не может быть пустым.";
  if (name.length > maxLength) return "Название длиннее " + String(maxLength) + " знаков.";
  if (/[\s~^:?*[\\\u0000-\u001f\u007f]/.test(name)) return "Без пробелов и знаков ~ ^ : ? * [ \\";
  if (name.startsWith("-") || name === "@" || name.includes("..") || name.includes("@{") || name.includes("//")) {
    return "Git не примет такое название.";
  }
  const parts = name.split("/");
  return parts.some((part) => part.startsWith(".") || part.endsWith(".lock") || part.endsWith(".")) || name.startsWith("/")
    ? "Git не примет такое название." : null;
}

/** "main" is a branch, "feat/" only the beginning of one. */
export const baseBranchProblem = (name: string): string | null =>
  name.endsWith("/") ? "Допишите название после косой черты." : branchNameProblem(name, 80);
export const branchPrefixProblem = (prefix: string): string | null => branchNameProblem(prefix, 32);

/** Follows `chooseBaseBranch` of the execution pool, whose barrel cannot be loaded in a browser. */
export const COMMON_BASE_BRANCH_NOTE =
  "Оставьте «main»: какая ветка основная, оркестратор спросит у самого проекта. Другое название подействует во всех проектах, где есть такая ветка.";
