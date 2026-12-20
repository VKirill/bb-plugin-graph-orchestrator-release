import type {
  PaidAdsEvaluateCallInput,
  PaidAdsEvaluateOutput,
  SocialPackEvaluateCallInput,
  SocialPackEvaluateOutput,
  WebsitePackEvaluateCallInput,
  WebsitePackEvaluateOutput,
} from "@/src/contracts/m9-growth-packs-schemas";

function wordTokens(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-zа-яё0-9]+/gi, " ")
      .trim()
      .split(/\s+/)
      .filter((tok) => tok.length >= 3),
  );
}

export function jaccardTokenSimilarity(left: string, right: string): number {
  const a = wordTokens(left);
  const b = wordTokens(right);
  if (a.size === 0 || b.size === 0) {
    return 0;
  }
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) {
      intersection += 1;
    }
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : Number((intersection / union).toFixed(4));
}

// --- Pack 1: Website & Landing-Page Pack ---
export function evaluateWebsiteGrowthPack(input: WebsitePackEvaluateCallInput): WebsitePackEvaluateOutput {
  const blockers: string[] = [];

  if (input.forkWithoutMerge === false) {
    blockers.push("Website edits must run on a forked visual draft branch before publish.");
  }

  const desktopPassed =
    input.desktopViewport.widthPx >= 1024 &&
    !input.desktopViewport.hasHorizontalOverflow &&
    (input.desktopViewport.consoleErrors ?? 0) === 0 &&
    (input.desktopViewport.brokenImages ?? 0) === 0;
  if (!desktopPassed) {
    blockers.push("Desktop viewport verification failed (width >= 1024, zero overflow/console/broken-image errors required).");
  }

  const mobilePassed =
    input.mobileViewport.widthPx <= 430 &&
    !input.mobileViewport.hasHorizontalOverflow &&
    (input.mobileViewport.consoleErrors ?? 0) === 0 &&
    (input.mobileViewport.brokenImages ?? 0) === 0;
  if (!mobilePassed) {
    blockers.push("Mobile viewport verification failed (<= 430px phone width, zero overflow/console/broken-image errors required).");
  }

  let winningAbVariantId: string | null = null;
  let winningConversionRate: number | null = null;
  let bestPosterior = -1;
  for (const variant of input.abVariants ?? []) {
    if (variant.visitors <= 0) {
      continue;
    }
    // Beta(1, 1) smoothed conversion posterior
    const posterior = (1 + variant.conversions) / (2 + variant.visitors);
    if (posterior > bestPosterior) {
      bestPosterior = posterior;
      winningAbVariantId = variant.variantId;
      winningConversionRate = Number((variant.conversions / variant.visitors).toFixed(4));
    }
  }

  return {
    publishAllowed: blockers.length === 0,
    desktopPassed,
    mobilePassed,
    blockers,
    winningAbVariantId,
    winningConversionRate,
  };
}

// --- Pack 2: Organic Social Pack (Threads, Instagram, Facebook) ---
export function evaluateOrganicSocialPack(
  input: SocialPackEvaluateCallInput,
  recentTopicsLast14Days: readonly string[],
): SocialPackEvaluateOutput {
  const blockers: string[] = [];

  // 14-day topic deduplication
  let duplicateOfTopic: string | null = null;
  let duplicateSimilarity = 0;
  for (const existing of recentTopicsLast14Days) {
    const sim = jaccardTokenSimilarity(input.candidateTopic, existing);
    if (sim > duplicateSimilarity) {
      duplicateSimilarity = sim;
      if (sim >= 0.55) {
        duplicateOfTopic = existing;
      }
    }
  }
  if (duplicateOfTopic !== null) {
    blockers.push("Topic duplicates a post from the last 14 days (" + duplicateOfTopic + ", Jaccard=" + duplicateSimilarity.toFixed(2) + ").");
  }

  // Fail-closed fact-check against PRODUCT-MAP.md facts
  const claims = input.candidateClaims ?? [];
  const facts = input.productMapFacts ?? [];
  const unsupportedClaims: string[] = [];
  if (claims.length > 0) {
    for (const claim of claims) {
      const claimTokens = wordTokens(claim);
      const supported = facts.some((fact) => {
        const factTokens = wordTokens(fact);
        if (claimTokens.size === 0) {
          return false;
        }
        let hits = 0;
        for (const token of claimTokens) {
          if (factTokens.has(token)) {
            hits += 1;
          }
        }
        return hits / claimTokens.size >= 0.5;
      });
      if (!supported) {
        unsupportedClaims.push(claim);
      }
    }
  }
  const factCheckPassed = unsupportedClaims.length === 0;
  if (!factCheckPassed) {
    blockers.push("Fail-closed PRODUCT-MAP.md fact-check failed for " + String(unsupportedClaims.length) + " claim(s).");
  }

  // Reader-reply question graph (5-7 day collection window, accepting replies 0..7 days old)
  const extractedReaderQuestions = (input.readerReplies ?? [])
    .filter((reply) => reply.ageDays <= 7 && (reply.text.includes("?") || /\b(как|почему|сколько|зачем|how|why|what|when)\b/i.test(reply.text)))
    .map((reply) => reply.text.trim())
    .slice(0, 10);

  const tasteWindowReady = (input.tasteApprovedCount ?? 0) >= 1 && (input.tasteRejectedCount ?? 0) >= 1;

  return {
    publishAllowed: blockers.length === 0,
    duplicateOfTopic,
    duplicateSimilarity,
    factCheckPassed,
    unsupportedClaims,
    extractedReaderQuestions,
    tasteWindowReady,
    blockers,
  };
}

// --- Pack 3: Paid Acquisition Pack (Yandex Direct, Meta Ads, Telegram Ads) ---
export function evaluatePaidAcquisitionPack(input: PaidAdsEvaluateCallInput): PaidAdsEvaluateOutput {
  const missingSet = new Set<string>();
  for (const creative of input.creatives) {
    if (creative.impressions === null) missingSet.add("impressions");
    if (creative.clicks === null) missingSet.add("clicks");
    if (creative.spendUsd === null) missingSet.add("spendUsd");
    if (creative.formFills === null) missingSet.add("formFills");
    if (creative.crmQualifiedLeads === null) missingSet.add("crmQualifiedLeads");
  }
  const missingColumns = [...missingSet];
  if (missingColumns.length > 0) {
    return {
      verdict: "refused_missing_columns",
      missingColumns,
      circuitBreakerReasons: ["Epistemic guard refused optimization: required telemetry columns are missing."],
      protectedExplorationCreativeIds: [],
      botFormFillSuspectedIds: [],
      topQualifiedCreativeId: null,
      unblockRequired: false,
    };
  }

  // 5x bid-cap and daily-spend circuit breaker
  const circuitBreakerReasons: string[] = [];
  const maxAllowedBid = input.baselineBidUsd * 5;
  for (const creative of input.creatives) {
    if (creative.proposedBidUsd > maxAllowedBid) {
      circuitBreakerReasons.push(
        "Creative " + creative.creativeId + " bid (" + creative.proposedBidUsd.toFixed(2) +
        ") exceeds 5x baseline bid cap (" + maxAllowedBid.toFixed(2) + ").",
      );
    }
  }
  if (input.proposedDailySpendUsd > input.maxDailySpendCapUsd) {
    circuitBreakerReasons.push(
      "Proposed daily spend (" + input.proposedDailySpendUsd.toFixed(2) +
      ") exceeds owner maxDailySpendCapUsd (" + input.maxDailySpendCapUsd.toFixed(2) + ").",
    );
  }
  if (input.proposedDailySpendUsd > input.baselineDailySpendUsd * 5) {
    circuitBreakerReasons.push(
      "Proposed daily spend (" + input.proposedDailySpendUsd.toFixed(2) +
      ") exceeds 5x baseline daily spend (" + (input.baselineDailySpendUsd * 5).toFixed(2) + ").",
    );
  }

  // Guaranteed exploration impression floor (prevents Advantage+ / auto-bidder budget starvation)
  const floor = input.minExplorationImpressionsFloor ?? 500;
  const protectedExplorationCreativeIds: string[] = [];
  const botFormFillSuspectedIds: string[] = [];
  let topQualifiedCreativeId: string | null = null;
  let bestQualifiedScore = -1;

  for (const creative of input.creatives) {
    const impressions = creative.impressions ?? 0;
    const spend = creative.spendUsd ?? 0;
    const forms = creative.formFills ?? 0;
    const crmLeads = creative.crmQualifiedLeads ?? 0;

    if (impressions < floor) {
      protectedExplorationCreativeIds.push(creative.creativeId);
    }
    // Bot form-fill detector: >= 10 form fills with < 10% offline CRM qualification
    if (forms >= 10 && crmLeads / forms < 0.1) {
      botFormFillSuspectedIds.push(creative.creativeId);
    }

    const qualificationRate = forms > 0 ? crmLeads / forms : 0;
    const qualifiedEfficiency = spend > 0 ? (crmLeads * (0.5 + qualificationRate)) / spend : crmLeads;
    if (crmLeads > 0 && !botFormFillSuspectedIds.includes(creative.creativeId) && qualifiedEfficiency > bestQualifiedScore) {
      bestQualifiedScore = qualifiedEfficiency;
      topQualifiedCreativeId = creative.creativeId;
    }
  }

  if (circuitBreakerReasons.length > 0) {
    return {
      verdict: "circuit_breaker_tripped",
      missingColumns: [],
      circuitBreakerReasons,
      protectedExplorationCreativeIds,
      botFormFillSuspectedIds,
      topQualifiedCreativeId,
      unblockRequired: true,
    };
  }

  return {
    verdict: "approved",
    missingColumns: [],
    circuitBreakerReasons: [],
    protectedExplorationCreativeIds,
    botFormFillSuspectedIds,
    topQualifiedCreativeId,
    unblockRequired: false,
  };
}
