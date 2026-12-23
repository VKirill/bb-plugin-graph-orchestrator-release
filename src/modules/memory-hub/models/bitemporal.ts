export interface NonRevivalDecision {
  admitted: boolean;
  reasonCode: "admitted_new" | "admitted_higher_version" | "admitted_operator_override" | "blocked_retracted_non_revival";
}

/**
 * Governed Persistent Memory (arXiv:2608.12476) non-revival invariant:
 * A retracted wiki page cannot silently reappear with the same content hash and
 * equal/lower version unless an explicit higher version or operator override is provided.
 */
export function evaluateNonRevivalAdmission(params: {
  retractedAt: number | null;
  retractedContentSha256: string | null;
  retractedVersion: number | null;
  incomingContentSha256: string;
  incomingVersion: number;
  operatorReadmit?: boolean;
}): NonRevivalDecision {
  if (params.retractedAt === null) {
    return { admitted: true, reasonCode: "admitted_new" };
  }
  if (params.operatorReadmit === true) {
    return { admitted: true, reasonCode: "admitted_operator_override" };
  }
  if (params.retractedVersion !== null && params.incomingVersion > params.retractedVersion) {
    return { admitted: true, reasonCode: "admitted_higher_version" };
  }
  if (
    params.retractedContentSha256 === params.incomingContentSha256 ||
    (params.retractedVersion !== null && params.incomingVersion <= params.retractedVersion)
  ) {
    return { admitted: false, reasonCode: "blocked_retracted_non_revival" };
  }
  return { admitted: true, reasonCode: "admitted_new" };
}
