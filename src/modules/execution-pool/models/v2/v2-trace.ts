/** What a pure v2 decision tells about itself. The models log nothing: the service that asked writes it out. */
export interface V2Trace {
  level: "debug" | "info" | "warn";
  /** Stands after `V2Driver.` in the log. */
  event: string;
  data: Record<string, unknown>;
}

export function v2Trace(level: V2Trace["level"], event: string, data: Record<string, unknown>): V2Trace {
  return { level, event, data };
}
