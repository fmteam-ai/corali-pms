// The Social / Marketing / video route contracts: for every API call a page makes, the route, the method, and the
// response fields the page reads. tests/marketing-route-contract.test.ts calls the real handlers and checks these fields
// are present; tests/marketing-route-contract-guard.test.ts checks that every fetch in those pages has an entry here
// (so a new call site, or a page calling a route that does not exist, fails a test instead of reaching the owner).
// Field paths are dotted; «items.0.x» means "the first element has x". A value may be null; it must not be missing.

export type Contract = {
  /** The route file under app/api/… */
  route: string;
  method: "GET" | "POST" | "PUT";
  /** Page / component files that make this call. */
  ui: string[];
  /** Response fields the page reads on success. */
  reads: string[];
  /** The fields read on failure (always error; some pages also read problems / errors). */
  errorReads: string[];
};

const STUDIO_STATE = ["ok", "brand", "items", "killSwitches", "accounts", "assets", "viewedAt"];
const VIDEO_STATE = ["ok", "recipes", "jobs", "videos", "music", "logos", "renders", "items", "presets", "aspects", "brand"];
const INBOX_STATE = ["ok", "leads", "activation.step", "activation.gate.reason", "activation.testEnvironment", "stats.sample", "stats.unchangedPercent", "reviews", "ugc"];
const DASHBOARD = ["ok", "today", "settings", "rule", "approvals", "proposals", "scheduled", "spend", "last7", "last30", "incremental", "alerts", "kill", "ai", "report", "tests"];

export const CONTRACTS: Record<string, Contract> = {
  "assets.list": { route: "app/api/pms/marketing/assets/route.ts", method: "GET", ui: ["app/pms/marketing/assets/assets-manager.tsx"], reads: ["ok", "assets", "blockedSocialPostIds"], errorReads: ["error"] },
  "assets.action": { route: "app/api/pms/marketing/assets/route.ts", method: "POST", ui: ["app/pms/marketing/assets/assets-manager.tsx"], reads: ["ok", "assets", "blockedSocialPostIds"], errorReads: ["error", "errors"] },
  "video-upload.post": { route: "app/api/pms/marketing/video-upload/route.ts", method: "POST", ui: ["app/pms/marketing/assets/media-upload.tsx"], reads: ["ok", "token", "chunkBytes", "id"], errorReads: ["error"] },
  "video-upload.put": { route: "app/api/pms/marketing/video-upload/route.ts", method: "PUT", ui: ["app/pms/marketing/assets/media-upload.tsx"], reads: ["ok", "received"], errorReads: ["error", "errors"] },
  "studio.post": { route: "app/api/pms/marketing/studio/route.ts", method: "POST", ui: ["app/pms/marketing/studio/studio-client.tsx"], reads: [...STUDIO_STATE, "decision.outcome"], errorReads: ["error", "problems"] },
  "video.get": { route: "app/api/pms/marketing/video/route.ts", method: "GET", ui: ["app/pms/marketing/video/video-editor.tsx"], reads: VIDEO_STATE, errorReads: [] },
  "video.post": { route: "app/api/pms/marketing/video/route.ts", method: "POST", ui: ["app/pms/marketing/video/video-editor.tsx"], reads: [...VIDEO_STATE, "recipe.id", "recipe.version", "recipe.recipe", "ids", "overlays", "subtitles", "srt", "status"], errorReads: ["error", "problems"] },
  "video-file.get": { route: "app/api/pms/marketing/video-file/[id]/route.ts", method: "GET", ui: ["app/pms/marketing/video/video-editor.tsx"], reads: [], errorReads: [] },
  "transcribe-settings.put": { route: "app/api/pms/marketing/transcribe/settings/route.ts", method: "PUT", ui: ["app/pms/marketing/settings/transcribe-settings-form.tsx"], reads: ["ok", "settings.enabled", "settings.provider", "settings.endpointHost", "settings.capCents", "settings.priceMicrosPerMin", "settings.keyConfigured"], errorReads: ["error"] },
  "ads.post": { route: "app/api/pms/marketing/ads/route.ts", method: "POST", ui: ["app/pms/marketing/ads/ads-tools.tsx"], reads: ["ok", "result"], errorReads: ["error", "problems"] },
  "inbox.get": { route: "app/api/pms/marketing/inbox/route.ts", method: "GET", ui: ["app/pms/marketing/inbox/inbox-client.tsx"], reads: ["ok", "detail.lead.id", "detail.lead.status", "detail.messages", "detail.history", "detail.suggestions"], errorReads: [] },
  "inbox.post": { route: "app/api/pms/marketing/inbox/route.ts", method: "POST", ui: ["app/pms/marketing/inbox/inbox-client.tsx"], reads: INBOX_STATE, errorReads: ["error"] },
  "analytics.get": { route: "app/api/pms/marketing/analytics/route.ts", method: "GET", ui: ["app/pms/marketing/page.tsx"], reads: DASHBOARD, errorReads: [] },
  "analytics.post": { route: "app/api/pms/marketing/analytics/route.ts", method: "POST", ui: ["app/pms/marketing/analytics-tools.tsx"], reads: ["ok"], errorReads: ["error", "problems"] },
  "calendar.post": { route: "app/api/pms/marketing/calendar/route.ts", method: "POST", ui: ["app/pms/marketing/calendar/calendar-client.tsx"], reads: ["ok"], errorReads: ["error"] },
  "links.post": { route: "app/api/pms/marketing/links/route.ts", method: "POST", ui: ["app/pms/marketing/opportunities/tools.tsx"], reads: ["ok"], errorReads: ["error", "check.problems"] },
  "offers.post": { route: "app/api/pms/marketing/offers/route.ts", method: "POST", ui: ["app/pms/marketing/opportunities/tools.tsx"], reads: ["ok"], errorReads: ["error"] },
  "settings.put": { route: "app/api/pms/marketing/settings/route.ts", method: "PUT", ui: ["app/pms/marketing/opportunities/tools.tsx"], reads: ["ok"], errorReads: ["error"] },
  "social.post": { route: "app/api/pms/social/route.ts", method: "POST", ui: ["app/pms/social/social-manager.tsx"], reads: ["ok", "posts", "messages", "guests", "bookingUrl"], errorReads: ["error"] },
  "campaigns.get": { route: "app/api/pms/campaigns/route.ts", method: "GET", ui: ["app/pms/campaigns/campaigns.tsx"], reads: ["ok", "campaigns", "unsubscribes", "presets", "emailReady", "whatsappReady"], errorReads: [] },
  "campaigns.post": { route: "app/api/pms/campaigns/route.ts", method: "POST", ui: ["app/pms/campaigns/campaigns.tsx"], reads: ["ok", "id", "campaigns", "unsubscribes", "presets", "emailReady", "whatsappReady"], errorReads: ["error", "hint"] },
  "campaigns-guests.get": { route: "app/api/pms/campaigns/guests/route.ts", method: "GET", ui: ["app/pms/campaigns/guest-list.tsx"], reads: ["ok", "counts.all", "rows", "total", "whatsappEligible"], errorReads: [] },
  "campaigns-image.get": { route: "app/api/pms/campaigns/image/route.ts", method: "GET", ui: ["app/pms/campaigns/campaigns.tsx"], reads: [], errorReads: [] },
  "approvals.post": { route: "app/api/pms/approvals/route.ts", method: "POST", ui: ["app/pms/approvals/decide-list.tsx"], reads: ["ok", "outcome"], errorReads: ["error", "code"] },
  "ai-budget.post": { route: "app/api/pms/ai-budget/route.ts", method: "POST", ui: ["app/pms/ai-usage/budget-form.tsx"], reads: ["ok"], errorReads: ["error"] },
};

/** Per-element fields the pages read from lists (checked on the first element the flow creates). */
export const ELEMENT_READS = {
  asset: ["id", "title", "kind", "status", "usable", "unusableReason", "previewUrl", "origin", "confirmedAt", "confirmedBy", "confirmedByName", "creator", "derivedFrom", "hasLocation", "needsLocationStrip", "licenceExpiresAt", "withdrawnReason"],
  studioItem: ["id", "hash", "status", "ready", "checks", "format", "language", "caption", "hashtags", "cta", "assetId", "scheduledAt", "linkUrl", "brief", "generatedBy", "blockedReason", "decisionReason", "manualUrl", "postStatus"],
  videoRecipe: ["id", "title", "recipe", "contentItemId", "version"],
  videoJob: ["id", "kind", "status", "progress", "recipeId", "recipeHash", "error"],
  lead: ["id", "status", "platform", "priority", "senderName", "sourceKind", "slaDueAt", "assignedRole", "bookingId", "needsHuman", "humanReasons", "lastMessage"],
  leadMessage: ["id", "direction", "body", "at"],
  leadHistory: ["kind", "actorKind", "at"],
  suggestion: ["id", "status", "draft"],
  socialPost: ["id", "status", "caption", "channels", "created_by", "scheduled_at", "author", "approver", "results_json"],
} as const;
