import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { CORE_BRIDGE_MIGRATION_STATEMENTS } from "@/src/modules/core-bridge/server";
import { MEMORY_HUB_BITEMPORAL_MIGRATION_STATEMENTS, MEMORY_HUB_MIGRATION_STATEMENTS } from "@/src/modules/memory-hub/server";
import { PM_ROOM_MIGRATION_STATEMENTS } from "@/src/modules/pm-room/server";
import { DAG_SQLITE_MIGRATION_STATEMENTS } from "@/src/shared/earlier-tables";

/** The tables of the memory with everything that comes before them in the plugin, in the same order. */
export function migrateMemoryTables(bb: BbPluginApi): void {
  const database = bb.storage.database();
  database.pragma("foreign_keys = ON");
  bb.storage.migrate(database, [
    ...CORE_BRIDGE_MIGRATION_STATEMENTS,
    ...DAG_SQLITE_MIGRATION_STATEMENTS,
    ...MEMORY_HUB_MIGRATION_STATEMENTS,
    ...PM_ROOM_MIGRATION_STATEMENTS,
    ...MEMORY_HUB_BITEMPORAL_MIGRATION_STATEMENTS,
  ]);
}
