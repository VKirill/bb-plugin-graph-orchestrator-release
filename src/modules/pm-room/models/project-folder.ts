/** A folder with a single repository beside texts may be a project of its own; with two, nobody can say which one is meant. */
export const isShelfOfProjects = (repositoriesInside: readonly string[]): boolean => repositoriesInside.length > 1;
