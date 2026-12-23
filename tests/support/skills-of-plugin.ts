import { existsSync, readdirSync } from "node:fs";

/** The skills this plugin ships, as BB finds them. It drops everything a plugin offers a chat when one name is unknown. */
export const SKILLS_OF_PLUGIN = readdirSync("skills").filter((name) => existsSync("skills/" + name + "/SKILL.md"));
