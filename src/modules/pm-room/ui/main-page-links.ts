/** Addresses inside the main page. */
export const MAIN_PAGE = "graph-orchestrator";

export type MainPagePlace = { tab: "runs"; runId?: string };

export function subPathOf(place: MainPagePlace): string {
  return place.runId === undefined ? place.tab : place.tab + "/" + place.runId;
}

export function placeInMainPage(subPath: string): MainPagePlace {
  let parts: string[];
  try {
    parts = subPath.split("/").map(decodeURIComponent);
  } catch {
    return { tab: "runs" };
  }
  const [tab, ...name] = parts;
  const runId = name.join("/");
  return tab === "runs" && runId !== "" ? { tab: "runs", runId } : { tab: "runs" };
}
