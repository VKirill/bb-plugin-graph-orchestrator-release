import { experimental_useProviders, useBbNavigate, useRealtimeConnectionState } from "@get-bb/plugin-sdk/app";

/** Some surfaces of BB have no navigation, and some builds no list of providers. A screen then does without. */
export function useOptionalNavigate(): ReturnType<typeof useBbNavigate> | null {
  try {
    return useBbNavigate();
  } catch {
    return null;
  }
}

export function useOptionalProviders(): ReturnType<typeof experimental_useProviders> {
  try {
    return experimental_useProviders();
  } catch {
    return { status: "error", providers: [] };
  }
}

/** Whether events of the hub arrive. Where BB does not say, they are taken to. */
export function useOptionalConnection(): ReturnType<typeof useRealtimeConnectionState> {
  try {
    return useRealtimeConnectionState();
  } catch {
    return "connected";
  }
}
