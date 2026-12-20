import { z } from "zod";

export const capabilitySourceSchema = z.enum(["mcphub", "browser_automation", "playbook", "missing"]);
export type CapabilitySource = z.infer<typeof capabilitySourceSchema>;

export const capabilityResolveInputSchema = z.strictObject({
  need: z.string().min(1).max(300),
  domain: z.string().min(1).max(64).optional(),
  availableMcpTools: z.array(z.string().min(1)).default([]),
  browserAutomationLoggedIn: z.array(z.string().min(1)).default([]),
  playbookSlugs: z.array(z.string().min(1)).default([]),
});
export type CapabilityResolveCallInput = z.input<typeof capabilityResolveInputSchema>;

export const capabilityResolveOutputSchema = z.strictObject({
  resolved: z.boolean(),
  source: capabilitySourceSchema,
  matchedTarget: z.string().nullable(),
  recommendedForgeKind: z.enum(["skill", "mcp"]).nullable(),
  reason: z.string(),
});
export type CapabilityResolveOutput = z.infer<typeof capabilityResolveOutputSchema>;

export const forgeArtifactKindSchema = z.enum(["skill", "mcp", "spend_policy"]);
export type ForgeArtifactKind = z.infer<typeof forgeArtifactKindSchema>;

export const forgeArtifactStatusSchema = z.enum([
  "sandbox_passed",
  "sandbox_failed",
  "active",
  "rejected",
]);
export type ForgeArtifactStatus = z.infer<typeof forgeArtifactStatusSchema>;

export const forgeProposeInputSchema = z.strictObject({
  projectId: z.string().min(1).max(160),
  kind: forgeArtifactKindSchema,
  slug: z.string().min(1).max(80).regex(/^[a-z0-9][a-z0-9-_]*$/),
  title: z.string().min(1).max(160),
  summary: z.string().min(1).max(600),
  sourceCode: z.string().min(1).max(32000),
  testResults: z.strictObject({
    passedCount: z.number().int().nonnegative(),
    failedCount: z.number().int().nonnegative(),
    summary: z.string().max(400).default(""),
  }),
  maxSpendCapUsd: z.number().nonnegative().max(100_000).nullable().optional(),
});
export type ForgeProposeCallInput = z.input<typeof forgeProposeInputSchema>;

export const forgeArtifactRecordSchema = z.strictObject({
  artifactId: z.string().min(1),
  projectId: z.string().min(1),
  kind: forgeArtifactKindSchema,
  slug: z.string().min(1),
  title: z.string().min(1),
  summary: z.string().min(1),
  status: forgeArtifactStatusSchema,
  gitleaksClean: z.boolean(),
  testsPassed: z.boolean(),
  failureReasons: z.array(z.string()),
  maxSpendCapUsd: z.number().nullable(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type ForgeArtifactRecord = z.infer<typeof forgeArtifactRecordSchema>;

export const forgeDecideInputSchema = z.strictObject({
  artifactId: z.string().min(1),
  decision: z.enum(["activate", "reject"]),
  note: z.string().max(400).optional(),
});
export type ForgeDecideCallInput = z.input<typeof forgeDecideInputSchema>;

export const unblockCardKindSchema = z.enum([
  "login_required",
  "captcha",
  "antibot",
  "spend_approval",
  "external_oauth",
]);
export type UnblockCardKind = z.infer<typeof unblockCardKindSchema>;

export const unblockCardCreateInputSchema = z.strictObject({
  projectId: z.string().min(1).max(160),
  runId: z.string().min(1).max(160).optional(),
  kind: unblockCardKindSchema,
  platform: z.string().min(1).max(64),
  title: z.string().min(1).max(160),
  instructions: z.string().min(1).max(800),
  targetUrl: z.string().max(500).optional(),
});
export type UnblockCardCreateCallInput = z.input<typeof unblockCardCreateInputSchema>;

export const unblockCardRecordSchema = z.strictObject({
  cardId: z.string().min(1),
  projectId: z.string().min(1),
  runId: z.string().nullable(),
  kind: unblockCardKindSchema,
  platform: z.string().min(1),
  title: z.string().min(1),
  instructions: z.string().min(1),
  targetUrl: z.string().nullable(),
  status: z.enum(["open", "resolved", "cancelled"]),
  resolutionNote: z.string().nullable(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type UnblockCardRecord = z.infer<typeof unblockCardRecordSchema>;

export const unblockCardResolveInputSchema = z.strictObject({
  cardId: z.string().min(1),
  decision: z.enum(["resolved", "cancelled"]),
  resolutionNote: z.string().max(400).optional(),
});
export type UnblockCardResolveCallInput = z.input<typeof unblockCardResolveInputSchema>;

// --- Growth Pack 1: Website & Landing-Page Pack ---
export const viewportProbeSchema = z.strictObject({
  widthPx: z.number().int().positive(),
  heightPx: z.number().int().positive(),
  hasHorizontalOverflow: z.boolean(),
  consoleErrors: z.number().int().nonnegative().default(0),
  brokenImages: z.number().int().nonnegative().default(0),
  lcpMs: z.number().nonnegative().optional(),
});
export type ViewportProbe = z.input<typeof viewportProbeSchema>;

export const websitePackEvaluateInputSchema = z.strictObject({
  projectId: z.string().min(1).max(160),
  draftBranch: z.string().min(1).max(120),
  forkWithoutMerge: z.boolean().default(true),
  desktopViewport: viewportProbeSchema,
  mobileViewport: viewportProbeSchema,
  abVariants: z.array(z.strictObject({
    variantId: z.string().min(1).max(80),
    headline: z.string().min(1).max(200),
    visitors: z.number().int().nonnegative(),
    conversions: z.number().int().nonnegative(),
  })).default([]),
});
export type WebsitePackEvaluateCallInput = z.input<typeof websitePackEvaluateInputSchema>;

export const websitePackEvaluateOutputSchema = z.strictObject({
  publishAllowed: z.boolean(),
  desktopPassed: z.boolean(),
  mobilePassed: z.boolean(),
  blockers: z.array(z.string()),
  winningAbVariantId: z.string().nullable(),
  winningConversionRate: z.number().min(0).max(1).nullable(),
});
export type WebsitePackEvaluateOutput = z.infer<typeof websitePackEvaluateOutputSchema>;

// --- Growth Pack 2: Organic Social Pack (Threads, Instagram, Facebook) ---
export const socialPlatformSchema = z.enum(["threads", "instagram", "facebook"]);
export type SocialPlatform = z.infer<typeof socialPlatformSchema>;

export const socialPackEvaluateInputSchema = z.strictObject({
  projectId: z.string().min(1).max(160),
  platform: socialPlatformSchema,
  candidateTopic: z.string().min(1).max(240),
  candidateDraft: z.string().min(1).max(8000),
  candidateClaims: z.array(z.string().min(1).max(300)).default([]),
  productMapFacts: z.array(z.string().min(1).max(400)).default([]),
  readerReplies: z.array(z.strictObject({
    replyId: z.string().min(1),
    text: z.string().min(1).max(600),
    ageDays: z.number().nonnegative(),
  })).default([]),
  tasteApprovedCount: z.number().int().nonnegative().default(0),
  tasteRejectedCount: z.number().int().nonnegative().default(0),
});
export type SocialPackEvaluateCallInput = z.input<typeof socialPackEvaluateInputSchema>;

export const socialPackEvaluateOutputSchema = z.strictObject({
  publishAllowed: z.boolean(),
  duplicateOfTopic: z.string().nullable(),
  duplicateSimilarity: z.number().min(0).max(1),
  factCheckPassed: z.boolean(),
  unsupportedClaims: z.array(z.string()),
  extractedReaderQuestions: z.array(z.string()),
  tasteWindowReady: z.boolean(),
  blockers: z.array(z.string()),
});
export type SocialPackEvaluateOutput = z.infer<typeof socialPackEvaluateOutputSchema>;

// --- Growth Pack 3: Paid Acquisition Pack (Yandex Direct, Meta Ads, Telegram Ads) ---
export const paidAdChannelSchema = z.enum(["yandex_direct", "meta_ads", "telegram_ads"]);
export type PaidAdChannel = z.infer<typeof paidAdChannelSchema>;

export const paidAdCreativeMetricsSchema = z.strictObject({
  creativeId: z.string().min(1).max(80),
  impressions: z.number().int().nonnegative().nullable(),
  clicks: z.number().int().nonnegative().nullable(),
  spendUsd: z.number().nonnegative().nullable(),
  formFills: z.number().int().nonnegative().nullable(),
  crmQualifiedLeads: z.number().int().nonnegative().nullable(),
  revenueUsd: z.number().nonnegative().default(0),
  proposedBidUsd: z.number().nonnegative(),
});
export type PaidAdCreativeMetrics = z.input<typeof paidAdCreativeMetricsSchema>;

export const paidAdsEvaluateInputSchema = z.strictObject({
  projectId: z.string().min(1).max(160),
  channel: paidAdChannelSchema,
  campaignName: z.string().min(1).max(160),
  baselineBidUsd: z.number().positive(),
  baselineDailySpendUsd: z.number().positive(),
  proposedDailySpendUsd: z.number().nonnegative(),
  maxDailySpendCapUsd: z.number().positive(),
  minExplorationImpressionsFloor: z.number().int().positive().default(500),
  creatives: z.array(paidAdCreativeMetricsSchema).min(1).max(50),
});
export type PaidAdsEvaluateCallInput = z.input<typeof paidAdsEvaluateInputSchema>;

export const paidAdsEvaluateOutputSchema = z.strictObject({
  verdict: z.enum(["approved", "refused_missing_columns", "circuit_breaker_tripped"]),
  missingColumns: z.array(z.string()),
  circuitBreakerReasons: z.array(z.string()),
  protectedExplorationCreativeIds: z.array(z.string()),
  botFormFillSuspectedIds: z.array(z.string()),
  topQualifiedCreativeId: z.string().nullable(),
  unblockRequired: z.boolean(),
});
export type PaidAdsEvaluateOutput = z.infer<typeof paidAdsEvaluateOutputSchema>;

export const m9OverviewInputSchema = z.strictObject({
  projectId: z.string().min(1).max(160).optional(),
});
export type M9OverviewCallInput = z.input<typeof m9OverviewInputSchema>;

export const m9OverviewOutputSchema = z.strictObject({
  forgeArtifacts: z.array(forgeArtifactRecordSchema),
  openUnblockCards: z.array(unblockCardRecordSchema),
  totalEvaluations: z.number().int().nonnegative(),
  recentSocialTopicsCount: z.number().int().nonnegative(),
});
export type M9OverviewOutput = z.infer<typeof m9OverviewOutputSchema>;
