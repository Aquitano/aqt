import {
  CommitBatch,
  CommitBatchResult,
  ContentHash,
  EnrollRequest,
  EnrollResponse,
  ImageBatch,
  ImageKey,
  IngestBatch,
  IngestResult,
  IsoDate,
  LimitBatch,
  LimitBatchResult,
  MachineId,
  maxImageBytes,
  RepositoryTask,
  T3Batch,
  T3BatchResult,
  Tombstone,
} from "@aqt/turnstash-core";
import { Context, Schema, Struct } from "effect";
import {
  HttpApi,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiMiddleware,
  HttpApiSchema,
  HttpApiSecurity,
} from "effect/http-api";

import { FindQuery, FindResult, ReadQuery, ReadResult } from "./find.ts";
import {
  Analysis,
  BookmarkInput,
  BookmarkNote,
  BookmarkPage,
  BookmarkView,
  CacheBreakReport,
  LimitDrain,
  LimitDrainQuery,
  LimitsQuery,
  LimitsReport,
  LimitsOverview,
  CurrentLimitsReport,
  MarkdownExport,
  MarkdownExportInput,
  ApiTokenCreated,
  ApiTokenView,
  ConversationDetail,
  ConversationListQuery,
  ConversationPage,
  Health,
  Iso,
  MachineDetail,
  MachineSummary,
  MachineRosterEntry,
  MessagePage,
  MessageQuery,
  NulFreeString,
  Overall,
  PageLimit,
  PricingCatalogView,
  PricingRuleInput,
  PricingRuleView,
  ProjectDetail,
  ProjectRow,
  QueryInput,
  QueryResult,
  RequestDetail,
  SearchQuery,
  SearchResult,
  Stats,
  StatsDaily,
  StatsFilter,
  SubscriptionPlan,
  SubscriptionPlanChange,
  SubscriptionPlanInput,
  SubscriptionPlanPatch,
  TimelinePage,
  TimelineQuery,
  TokenScope,
  UnpricedModelRow,
  Uuid,
} from "./schemas.ts";

export class Unauthorized extends Schema.TaggedError<Unauthorized>()(
  "Unauthorized",
  { reason: Schema.Literals(["missing", "invalid", "scope"]) },
  { httpApiStatus: 401 },
) {}

export class NotFound extends Schema.TaggedError<NotFound>()(
  "NotFound",
  { entity: Schema.String, id: Schema.String },
  { httpApiStatus: 404 },
) {}

export class BadRequest extends Schema.TaggedError<BadRequest>()(
  "BadRequest",
  { message: Schema.String },
  { httpApiStatus: 400 },
) {}

export class TimelineChanged extends Schema.TaggedError<TimelineChanged>()(
  "TimelineChanged",
  {},
  { httpApiStatus: 409 },
) {}

// Two periods of one provider on the same day would count that day's plan cost twice.
export class PlanOverlap extends Schema.TaggedError<PlanOverlap>()(
  "PlanOverlap",
  { existing: SubscriptionPlan },
  { httpApiStatus: 409 },
) {}

export class PlanEndsBeforeStart extends Schema.TaggedError<PlanEndsBeforeStart>()(
  "PlanEndsBeforeStart",
  { startedOn: IsoDate, endedOn: IsoDate },
  { httpApiStatus: 400 },
) {}

export type Actor =
  | { readonly kind: "admin" }
  | { readonly kind: "machine"; readonly machineId: MachineId }
  | {
      readonly kind: "token";
      readonly tokenId: string;
      readonly scopes: ReadonlyArray<TokenScope>;
    };

export class CurrentActor extends Context.Service<CurrentActor, Actor>()(
  "@turnstash/CurrentActor",
) {}

export const dashboardCookie = "__Host-turnstash-session";
const dashboardSecurity = {
  bearer: HttpApiSecurity.bearer,
  session: HttpApiSecurity.apiKey({ key: dashboardCookie, in: "cookie" }),
};

export class AdminAuth extends HttpApiMiddleware.Service<AdminAuth, { provides: CurrentActor }>()(
  "@turnstash/AdminAuth",
  { security: dashboardSecurity, error: Unauthorized },
) {}

export class ReadAuth extends HttpApiMiddleware.Service<ReadAuth, { provides: CurrentActor }>()(
  "@turnstash/ReadAuth",
  { security: dashboardSecurity, error: Unauthorized },
) {}

export class MachineAuth extends HttpApiMiddleware.Service<
  MachineAuth,
  { provides: CurrentActor }
>()("@turnstash/MachineAuth", {
  security: { bearer: HttpApiSecurity.bearer },
  error: Unauthorized,
}) {}

const RangeQuery = Struct.pick(StatsFilter.fields, ["from", "to", "timeZone"]);

export const health = HttpApiEndpoint.get("health", "/health", { success: Health });

export const ingestGroup = HttpApiGroup.make("ingest")
  .add(
    HttpApiEndpoint.post("pushBatch", "/batches", {
      payload: IngestBatch,
      success: IngestResult,
      error: BadRequest,
    }),
    // Names the images of records already sent, and answers which of them the server lacks. It cannot take an
    // unknown one, because it does not have the record, as after the restore of an older database.
    HttpApiEndpoint.post("linkImages", "/images", {
      payload: ImageBatch,
      success: Schema.Struct({
        missing: Schema.Array(ContentHash),
        unknown: Schema.Array(ContentHash),
      }),
      error: BadRequest,
    }),
    HttpApiEndpoint.put("pushImage", "/images/:sha256", {
      params: { sha256: ContentHash },
      payload: HttpApiSchema.StreamUint8Array({ maxBytes: maxImageBytes }),
      success: HttpApiSchema.NoContent,
      error: BadRequest,
    }),
    HttpApiEndpoint.get("tombstones", "/tombstones", {
      query: { since: Schema.optionalKey(Iso) },
      success: Schema.Array(Tombstone),
    }),
    HttpApiEndpoint.get("repositories", "/repositories", {
      success: Schema.Array(RepositoryTask),
      error: BadRequest,
    }),
    HttpApiEndpoint.post("pushCommits", "/commits", {
      payload: CommitBatch,
      success: CommitBatchResult,
      error: BadRequest,
    }),
    HttpApiEndpoint.post("pushLimits", "/limits", {
      payload: LimitBatch,
      success: LimitBatchResult,
      error: BadRequest,
    }),
    HttpApiEndpoint.post("pushT3", "/t3", {
      payload: T3Batch,
      success: T3BatchResult,
      error: BadRequest,
    }),
  )
  .prefix("/ingest")
  .middleware(MachineAuth);

const readGroup = HttpApiGroup.make("read")
  .add(
    HttpApiEndpoint.get("listBookmarks", "/bookmarks", {
      query: {
        conversationId: Schema.optionalKey(Uuid),
        cursor: Schema.optionalKey(Uuid),
        limit: Schema.optionalKey(PageLimit),
      },
      success: BookmarkPage,
      error: NotFound,
    }),
    HttpApiEndpoint.post("exportMarkdown", "/conversations/:id/export", {
      params: { id: Uuid },
      payload: MarkdownExportInput,
      success: MarkdownExport,
      error: [NotFound, BadRequest],
    }),
    HttpApiEndpoint.get("stats", "/stats", { query: StatsFilter, success: Stats }),
    HttpApiEndpoint.get("statsOverall", "/stats/overall", { query: StatsFilter, success: Overall }),
    HttpApiEndpoint.get("statsDaily", "/stats/daily", { query: StatsFilter, success: StatsDaily }),
    HttpApiEndpoint.get("analysis", "/analysis", { query: StatsFilter, success: Analysis }),
    HttpApiEndpoint.get("cacheBreaks", "/analysis/cache-breaks", {
      query: StatsFilter,
      success: CacheBreakReport,
    }),
    HttpApiEndpoint.get("limits", "/limits", { query: LimitsQuery, success: LimitsReport }),
    HttpApiEndpoint.get("limitsOverview", "/limits/overview", {
      query: LimitsQuery,
      success: LimitsOverview,
    }),
    HttpApiEndpoint.get("currentLimits", "/limits/current", { success: CurrentLimitsReport }),
    HttpApiEndpoint.get("limitDrain", "/limits/drain", {
      query: LimitDrainQuery,
      success: LimitDrain,
    }),
    HttpApiEndpoint.get("listConversations", "/conversations", {
      query: ConversationListQuery,
      success: ConversationPage,
    }),
    HttpApiEndpoint.get("getConversation", "/conversations/:id", {
      params: { id: Uuid },
      success: ConversationDetail,
      error: NotFound,
    }),
    HttpApiEndpoint.get("getTimeline", "/conversations/:id/timeline", {
      params: { id: Uuid },
      query: TimelineQuery,
      success: TimelinePage,
      error: [NotFound, BadRequest, TimelineChanged],
    }),
    HttpApiEndpoint.get("getMessages", "/conversations/:id/messages", {
      params: { id: Uuid },
      query: MessageQuery,
      success: MessagePage,
      error: NotFound,
    }),
    HttpApiEndpoint.get("getToolOutput", "/tools/:id/output", {
      params: { id: Uuid },
      success: Schema.Struct({ output: Schema.NullOr(Schema.String) }),
      error: NotFound,
    }),
    HttpApiEndpoint.get("getBlob", "/blobs/:key", {
      params: { key: ImageKey },
      success: Schema.Uint8Array.pipe(HttpApiSchema.asUint8Array()),
      error: NotFound,
    }),
    HttpApiEndpoint.get("getRequest", "/requests/:id", {
      params: { id: Uuid },
      success: RequestDetail,
      error: NotFound,
    }),
    HttpApiEndpoint.get("search", "/search", { query: SearchQuery, success: SearchResult }),
    HttpApiEndpoint.get("find", "/find", {
      query: FindQuery,
      success: FindResult,
      error: BadRequest,
    }),
    HttpApiEndpoint.get("readSession", "/conversations/:id/read", {
      params: { id: Uuid },
      query: ReadQuery,
      success: ReadResult,
      error: NotFound,
    }),
    HttpApiEndpoint.post("query", "/query", {
      payload: QueryInput,
      success: QueryResult,
      error: BadRequest,
    }),
    HttpApiEndpoint.get("listMachines", "/machines", { success: Schema.Array(MachineSummary) }),
    HttpApiEndpoint.get("machineRoster", "/machines/roster", {
      success: Schema.Array(MachineRosterEntry),
    }),
    HttpApiEndpoint.get("getMachine", "/machines/:id", {
      params: { id: Uuid },
      query: RangeQuery,
      success: MachineDetail,
      error: NotFound,
    }),
    HttpApiEndpoint.get("projectKeys", "/archive/projects", {
      query: StatsFilter,
      success: Schema.Array(Schema.String),
    }),
    HttpApiEndpoint.get("listProjects", "/projects", {
      query: RangeQuery,
      success: Schema.Array(ProjectRow),
    }),
    HttpApiEndpoint.get("getProject", "/projects/:key", {
      params: { key: NulFreeString },
      query: RangeQuery,
      success: ProjectDetail,
      error: NotFound,
    }),
    HttpApiEndpoint.get("listPlans", "/plans", { success: Schema.Array(SubscriptionPlan) }),
  )
  .middleware(ReadAuth);

const adminGroup = HttpApiGroup.make("admin")
  .add(
    HttpApiEndpoint.post("createBookmark", "/bookmarks", {
      payload: BookmarkInput,
      success: BookmarkView,
      error: [NotFound, BadRequest],
    }),
    HttpApiEndpoint.patch("updateBookmark", "/bookmarks/:id", {
      params: { id: Uuid },
      payload: Schema.Struct({ note: BookmarkNote }),
      success: BookmarkView,
      error: NotFound,
    }),
    HttpApiEndpoint.delete("deleteBookmark", "/bookmarks/:id", {
      params: { id: Uuid },
      success: HttpApiSchema.NoContent,
      error: NotFound,
    }),
    HttpApiEndpoint.post("enroll", "/enroll", { payload: EnrollRequest, success: EnrollResponse }),
    HttpApiEndpoint.delete("deleteConversation", "/conversations/:id", {
      params: { id: Uuid },
      success: HttpApiSchema.NoContent,
      error: NotFound,
    }),
    HttpApiEndpoint.post("createPlan", "/plans", {
      payload: SubscriptionPlanInput,
      success: SubscriptionPlan,
      error: [PlanOverlap, PlanEndsBeforeStart],
    }),
    HttpApiEndpoint.patch("updatePlan", "/plans/:id", {
      params: { id: Uuid },
      payload: SubscriptionPlanPatch,
      success: SubscriptionPlan,
      error: [NotFound, PlanOverlap, PlanEndsBeforeStart],
    }),
    HttpApiEndpoint.post("changePlan", "/plans/:id/change", {
      params: { id: Uuid },
      payload: SubscriptionPlanChange,
      success: SubscriptionPlan,
      error: [NotFound, PlanOverlap, PlanEndsBeforeStart],
    }),
    HttpApiEndpoint.delete("deletePlan", "/plans/:id", {
      params: { id: Uuid },
      success: HttpApiSchema.NoContent,
      error: NotFound,
    }),
    HttpApiEndpoint.get("listCatalogs", "/pricing/catalogs", {
      success: Schema.Array(PricingCatalogView),
    }),
    HttpApiEndpoint.post("refreshPricing", "/pricing/refresh", {
      success: PricingCatalogView,
      error: BadRequest,
    }),
    HttpApiEndpoint.post("revalue", "/pricing/revalue", {
      payload: Schema.Struct({ catalogVersion: NulFreeString }),
      success: Schema.Struct({ queued: Schema.Boolean }),
      error: NotFound,
    }),
    HttpApiEndpoint.get("listRules", "/pricing/rules", { success: Schema.Array(PricingRuleView) }),
    HttpApiEndpoint.put("upsertRule", "/pricing/rules", {
      payload: PricingRuleInput,
      success: PricingRuleView,
      error: BadRequest,
    }),
    HttpApiEndpoint.delete("deleteRule", "/pricing/rules", {
      query: { model: NulFreeString },
      success: HttpApiSchema.NoContent,
      error: NotFound,
    }),
    HttpApiEndpoint.get("listUnpricedModels", "/pricing/unpriced", {
      success: Schema.Array(UnpricedModelRow),
    }),
    HttpApiEndpoint.get("listTokens", "/tokens", { success: Schema.Array(ApiTokenView) }),
    HttpApiEndpoint.post("createToken", "/tokens", {
      payload: Schema.Struct({ name: NulFreeString, scopes: Schema.Array(TokenScope) }),
      success: ApiTokenCreated,
    }),
    HttpApiEndpoint.delete("deleteToken", "/tokens/:id", {
      params: { id: Uuid },
      success: HttpApiSchema.NoContent,
      error: NotFound,
    }),
  )
  .middleware(AdminAuth);

export const Api = HttpApi.make("turnstash")
  .add(HttpApiGroup.make("system").add(health))
  .add(ingestGroup)
  .add(readGroup)
  .add(adminGroup)
  .prefix("/api");
