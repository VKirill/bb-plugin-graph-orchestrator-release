/** Addresses inside the main page. Whoever links to it builds the address here, and the page reads it here. */
export const MAIN_PAGE = "graph-orchestrator";

export type MainPagePlace = { tab: "runs"; runId?: string } | { tab: "project" | "memory" | "night"; runId?: undefined };

export function subPathOf(place: MainPagePlace): string {
  return place.runId === undefined ? place.tab : place.tab + "/" + place.runId;
}

/**
 * BB hands every part over percent-encoded. A run may be called "feature/cart", so all parts after the tab are its
 * name. Anything that is no known address leads to the list of runs.
 */
export function placeInMainPage(subPath: string): MainPagePlace {
  let parts: string[];
  try {
    parts = subPath.split("/").map(decodeURIComponent);
  } catch {
    return { tab: "runs" };
  }
  const [tab, ...name] = parts;
  if (tab === "project" || tab === "memory" || tab === "night") return { tab };
  const runId = name.join("/");
  return tab === "runs" && runId !== "" ? { tab, runId } : { tab: "runs" };
}
