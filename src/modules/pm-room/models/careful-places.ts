/**
 * The places of a project where a mistake costs most: a run that touches one of them counts as risky and gets the security
 * reviewer. Pure: the settings were read before.
 */
import type { CarefulPlace, CoveredPath } from "@/src/contracts/careful-places-schemas";
import type { ProjectSettings } from "@/src/contracts/pm-schemas";
import { zonesSeenFrom } from "@/src/shared/risk-zones";

/** What this project has beyond the places every project has: those a setup marked, and those written into its own list by hand. */
export function ownCarefulPaths(common: readonly string[], { isOwn, changes, carefulPaths }: ProjectSettings): string[] {
  const written = isOwn ? (changes.slopFreeZones ?? []).filter((zone) => !common.includes(zone)) : [];
  return [...new Set([...carefulPaths, ...written])];
}

/**
 * What the top of a repository has beyond the places every project has, for a folder inside it; `way` leads down there. A
 * mistake costs the same whichever folder the work was started from, so this is the one setting that passes down.
 */
export function carefulPathsFromTop(way: string, common: readonly string[], top: ProjectSettings): string[] {
  return zonesSeenFrom(way, ownCarefulPaths(common, top));
}

/** A path without a file would raise nothing, and nobody would ever notice. */
export function slipsIn(places: readonly { words: string; paths: readonly CoveredPath[] }[]): string | null {
  const slips = places.flatMap(({ words, paths }) => paths.filter(({ fileCount }) => fileCount === 0).map(({ path }) => path + " (" + words + ")"));
  return slips.length === 0 ? null
    : "carefulPlaces: no file of the project lies in " + slips.join(", ") + ". Nothing was written. Name files or folders that exist, or leave the place out.";
}

/** Puts what the machine found back to the places it was asked for. */
export function coveredPlaces(places: readonly CarefulPlace[], covered: readonly CoveredPath[]): { words: string; paths: CoveredPath[] }[] {
  const found = new Map(covered.map((entry) => [entry.path, entry]));
  return places.map(({ words, paths }) => ({ words, paths: paths.map((path) => found.get(path) ?? { path, fileCount: 0, files: [] }) }));
}
