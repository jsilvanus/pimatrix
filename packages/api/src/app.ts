import { decide, PUBLIC_ROUTES } from "./access.js";
import fs from "node:fs";
import path from "node:path";
import { createFleet } from "fffleet";
import Fastify, { type FastifyInstance } from "fastify";
import { AmxTcpListener, type AmxControl } from "./amx/amx-listener.js";
import { GatewayClient } from "./gateway/gateway-client.js";
import { GatewayEventRelay } from "./gateway/gateway-events.js";
import { registerGatewayProxy } from "./gateway/gateway-proxy.js";
import { soundOutputReport } from "./sound-lanes.js";
import { RemoteAtem } from "./gateway/remote-atem.js";
import { CompositeService } from "./composite/composite-service.js";
import { registerCompositeRoutes } from "./composite/composite-routes.js";
import { KeyPagePublisher } from "./composite/key-publisher.js";
import type { AppConfig } from "./config.js";
import { createDisplayAdapter, type DisplayAdapter } from "./display-adapter.js";
import { PiMatrixEventBroker } from "./events.js";
import {
  buildFfmpegFilter,
  EffectsStore,
  type AspectRatioPreset,
  type CropPresetAction,
  type CropSettings,
  type MoveDirection,
  type RotationDegrees
} from "./effects/effects-model.js";
import type { RtspOutState } from "./app-state.js";
import { EffectsLayer } from "./effects/effects-layer.js";
import { createMediaMtxInspector } from "./media-mtx.js";
import {
  createOutputStore,
  getMultiview,
  getSources,
  multiviewSourceOrder,
  sourceDefinitions,
  type MultiviewLayoutMode,
  type MultiviewTilePiPgmStatus,
  type OutputId,
  type OutputSnapshot,
  type SourceId
} from "./model.js";
import { renderMultiviewHtml } from "./multiview-html.js";
import { PipgmSourceFeed } from "./piprogram/pipgm-sources.js";
import { EncoderPolicy } from "./encoder.js";
import { buildHamaCaptureSpec, StreamSupervisor } from "./stream-supervisor.js";
import { HamaOnDemand } from "./hama-on-demand.js";
import { HamaSettingsStore, parseHamaPatch } from "./hama-settings.js";
import { PiprogramClient, PiprogramFeed } from "./composite/piprogram-feed.js";
import { PIPROGRAM_PIPELINE_IDS, type PiprogramPipelineId } from "./composite/composite-model.js";
import { isIpWhitelisted } from "./ip-whitelist.js";
import { QuickOptionStore } from "./quick-options/quick-options-store.js";
import { applySnapshot, registerQuickOptionRoutes, type QuickOptionDeps } from "./quick-options/quick-options-routes.js";
import { computeFpsBudget, createSystemMetricsSampler, extractFleetWorkers } from "./telemetry.js";

/** Maps a failed camera CGI call to a 502 with a reason, so a bad login is visible in the API. */
export function buildApp(config: AppConfig, fetchImpl: typeof fetch = fetch): FastifyInstance {
  const app = Fastify({
    trustProxy: true,
    bodyLimit: 50 * 1024 * 1024, // 50 MB for direct .pptx, video, and image uploads
    logger: {
      level: process.env.LOG_LEVEL ?? "info",
      redact: ["req.headers.authorization", "req.headers.cookie"]
    }
  });

  const outputStore = createOutputStore();
  const effectsStore = new EffectsStore(sourceDefinitions.map((s) => s.id));
  // Effects decide which MediaMTX path a consumer reads (see effects-layer.ts); set once the layer exists.
  let sourcePath: (sourceId: string) => string = (sourceId) => sourceId;
  const displayAdapter: DisplayAdapter = createDisplayAdapter(config.displayMode, {
    ...config,
    resolvePath: (sourceId) => sourcePath(sourceId),
    resolveVideoFilter: (sourceId) => {
      if (sourceId === "hama") return null;
      if (sourcePath(sourceId).endsWith("-fx")) return null;
      const effects = effectsStore.get(sourceId);
      if (!effects || effects.fadeToBlack) return null;
      const filter = buildFfmpegFilter(effects.crop, effects.rotation, false);
      return filter === "null" ? null : filter;
    }
  });
  // ATEM, cameras and the Atlona matrix live in pigateway; this process passes those API calls on.
  const gateway = config.gatewayUrl ? new GatewayClient(config.gatewayUrl, config.gatewayApiKey, fetchImpl) : null;
  const atem = new RemoteAtem(gateway ?? new GatewayClient("http://127.0.0.1:1", undefined, fetchImpl));
  const eventBroker = new PiMatrixEventBroker();
  const gatewayEvents = gateway ? new GatewayEventRelay(gateway, eventBroker, app.log) : null;
  // One piprogram client for the composite slides and the PiPGM sources.
  const piprogramClient = config.piprogramUrl
    ? new PiprogramClient({
        baseUrl: config.piprogramUrl,
        apiKey: config.piprogramApiKey,
        fetch: fetchImpl,
        // One snapshot per pipeline per poll interval, shared by the composite feed and the PiPGM feed.
        snapshotCacheMs: Math.round(config.pipgmPollMs * 0.8)
      })
    : null;
  // One encoder choice for every ffmpeg publisher and the Hama capture: a hardware failure seen by one is remembered by all.
  const encoderPolicy = new EncoderPolicy({ fallback: config.encoderFallback, ffmpeg: config.compositeFfmpeg, logger: app.log });
  const effectsLayer = new EffectsLayer({
    rtspBase: config.mediaMtxRtspUrl,
    ffmpeg: config.compositeFfmpeg,
    encoder: config.compositeVideoCodec,
    encoderPolicy,
    getEffects: (sourceId) => effectsStore.get(sourceId as SourceId),
    // compose1 fades to its key colour, everything else to black.
    fadeColour: (sourceId): string | null => (sourceId === "compose1" ? compositeService.get("compose1").keyColor : null),
    selfApplied: new Set(["hama"]),
    // hdmi0/hdmi1 (ffplay -vf) and compose1 (liveFilterGraph) apply crop/rotation directly on raw streams.
    needsRelay: (sourceId) => rtspOutState.streaming && rtspOutState.sourceId === sourceId,
    logger: app.log
  });
  sourcePath = (sourceId) => effectsLayer.pathFor(sourceId);
  const compositeService = new CompositeService({
    dataDir: config.compositeDataDir,
    stateFile: path.join(config.compositeDataDir, "composites.json"),
    ffmpeg: config.compositeFfmpeg,
    // A live composite reads the raw source (or fade slate) and fuses crop/rotation directly into liveFilterGraph.
    liveSourceUrl: (sourceId): string | undefined => (config.mediaMtxRtspUrl ? `${config.mediaMtxRtspUrl.replace(/\/$/, "")}/${effectsLayer.pathFor(sourceId)}` : undefined),
    liveSourceFilter: (sourceId): string | undefined => {
      if (sourceId === "hama") return undefined;
      if (effectsLayer.pathFor(sourceId).endsWith("-fx")) return undefined;
      const effects = effectsStore.get(sourceId as SourceId);
      if (!effects || effects.fadeToBlack) return undefined;
      const filter = buildFfmpegFilter(effects.crop, effects.rotation, false);
      return filter === "null" ? undefined : filter;
    },
    // compose1 is published to MediaMTX, so the route can send it to any Pi HDMI output.
    player: new KeyPagePublisher({
      rtspUrl: config.mediaMtxRtspUrl ? `${config.mediaMtxRtspUrl.replace(/\/$/, "")}/compose1` : undefined,
      ffmpeg: config.compositeFfmpeg,
      encoder: config.compositeVideoCodec,
      encoderPolicy,
      stillInput: config.stillInput,
      logger: app.log
    }),
    atem,
    atemFillInputBase: config.atemMediaFillInput,
    onChange: (status) => eventBroker.emit({ type: "composite", data: { composite: status } })
  });
  registerCompositeRoutes(app, compositeService);
  // Slides from piprogram: composites with slideSource "piprogram" follow their pipeline's frame.
  const piprogramFeed = piprogramClient
    ? new PiprogramFeed(
        piprogramClient,
        {
          composites: () => compositeService.list(),
          setSlide: (id, png, slideOptions) => compositeService.setFeedSlide(id, png, slideOptions),
          clearSlide: (id) => compositeService.clearFeedSlide(id),
          reportError: (id, message) => compositeService.reportFeedError(id, message)
        },
        config.pipgmPollMs
      )
    : null;
  // The HDMI player moves from "starting" to "active" on a timer, not on a route call,
  // so keep the output store and the event stream in step with every state change.
  displayAdapter.onStateChange?.((observed) => {
    outputStore.setObservedState(observed.id, observed.observedSource, observed.state);
    const current = outputStore.get(observed.id);
    if (current) eventBroker.emit({ type: "output", data: { output: current } });
  });
  let multiviewLayout: MultiviewLayoutMode = "auto";
  const multiviewSlotOverrides = new Map<number, SourceId>();

  let rtspOutState: RtspOutState = {
    sourceId: "rtmp1",
    layout: "landscape",
    url: "rtsp://pimatrix.local:554/live",
    streaming: false,
    quality: "full",
    resolution: "1920x1080",
    bitrateKbps: 6200
  };

  const fleet = config.fffleetUrl ? createFleet({
    url: config.fffleetUrl,
    ...(config.fffleetToken ? { token: config.fffleetToken } : {}),
    ...(config.fffleetClientId && config.fffleetClientSecret
      ? { clientId: config.fffleetClientId, clientSecret: config.fffleetClientSecret, scope: "jobs" }
      : {}),
    fallback: "none",
    fetch: fetchImpl,
    requestTimeoutMs: 1500
  }) : null;

  // Width, height, format, frame rate and codec can be changed at runtime; the env values are the defaults.
  const hamaSettings = new HamaSettingsStore(config.hamaSettingsFile || undefined);
  const hamaConfig = () => hamaSettings.effective(config);
  // Capture must stay on the Pi that owns the USB device; never send /dev/video0 to a remote fleet.
  const localCaptureFleet = config.hamaEnabled ? createFleet({
    fallback: "none",
    local: { slots: { stream: 1 }, kinds: ["stream"] }
  }) : null;

  const captureSupervisor = new StreamSupervisor(
    localCaptureFleet,
    (attempt, encoder) => {
      const hamaEffects = effectsStore.get("hama");
      const filter =
        hamaEffects && (hamaEffects.crop.enabled || hamaEffects.fadeToBlack)
          ? hamaEffects.ffmpegFilter
          : undefined;
      return buildHamaCaptureSpec(hamaConfig(), attempt, filter, encoder);
    },
    config.hamaEnabled,
    config.streamRestartMinMs,
    config.streamRestartMaxMs,
    {
      policy: encoderPolicy,
      setting: () => {
        const codec = hamaConfig().hamaVideoCodec;
        return codec === "copy" || codec === undefined ? "libx264" : codec;
      }
    }
  );

  // Hama runs only while an output or the RTSP relay uses it, or while someone starts it by hand.
  const hamaOnDemand = new HamaOnDemand(captureSupervisor, config.hamaIdleGraceMs, () => ({
    routed: outputStore.list().some((output) => output.desiredSource === "hama"),
    relayed: rtspOutState.streaming && rtspOutState.sourceId === "hama"
  }));

  const mediaSnapshot = createMediaMtxInspector(config.mediaMtxApiUrl, fetchImpl, config.mediaMtxCacheMs);
  const mediaStatus = async () => {
    const snapshot = await mediaSnapshot();
    return !snapshot.configured ? "not-configured" : snapshot.connected ? "connected" : "unavailable";
  };
  const sampleSystemMetrics = createSystemMetricsSampler();
  const fleetDetails = async () => {
    if (!fleet) {
      return { status: "not-configured" as const, workers: [], capabilities: null };
    }
    try {
      const caps = await fleet.capabilities();
      let workersBody: unknown = undefined;
      if (config.fffleetUrl) {
        try {
          const headers: Record<string, string> = config.fffleetToken ? { authorization: `Bearer ${config.fffleetToken}` } : {};
          const res = await fetchImpl(`${config.fffleetUrl.replace(/\/+$/, "")}/v1/workers`, {
            headers,
            signal: AbortSignal.timeout(1000)
          });
          if (res.ok) workersBody = await res.json().catch(() => undefined);
        } catch {
          // Optional endpoint; capabilities() may already carry workers or slots.
        }
      }
      return {
        status: "connected" as const,
        workers: extractFleetWorkers(caps, workersBody),
        capabilities: caps
      };
    } catch {
      return { status: "unavailable" as const, workers: [], capabilities: null };
    }
  };
  const computeCurrentFps = () => {
    const capture = captureSupervisor.snapshot();
    const hamaEffects = effectsStore.get("hama");
    const hamaHasFilter = Boolean(hamaEffects && (hamaEffects.crop.enabled || hamaEffects.fadeToBlack));
    const eff = hamaConfig();
    const fxStreams = effectsLayer.activeStreams();
    return computeFpsBudget({
      hama: {
        active: capture.state === "running" || capture.state === "starting",
        fps: eff.hamaFrameRate,
        inputFormat: eff.hamaInputFormat,
        videoCodec: eff.hamaVideoCodec,
        hasFilter: hamaHasFilter
      },
      activePipgmIds: pipgmSources?.activeIds() ?? [],
      composites: compositeService.list(),
      effectsRelays: fxStreams.relays,
      effectsSlates: fxStreams.slates,
      outputs: outputStore.list()
    });
  };
  const captureStatus = () => {
    const state = captureSupervisor.snapshot().state;
    if (state === "disabled") return "not-configured";
    if (state === "starting") return "starting";
    if (state === "running") return "running";
    if (state === "stopping") return "stopping";
    return state;
  };

  // PiPGM1-3 pictures come from piprogram (see src/piprogram/pipgm-sources.ts).
  const pipgmPublisher = (id: PiprogramPipelineId) => new KeyPagePublisher({
    rtspUrl: `${pipgmRtspBase}/${id}`,
    ffmpeg: config.compositeFfmpeg,
    encoder: config.compositeVideoCodec,
    encoderPolicy,
    stillInput: config.stillInput,
    logger: app.log
  });
  const pipgmRtspBase = config.mediaMtxRtspUrl?.replace(/\/$/, "");
  const pipgmSources = piprogramClient && pipgmRtspBase
    ? new PipgmSourceFeed({
        client: piprogramClient,
        dataDir: path.join(config.compositeDataDir, "pipgm"),
        publish: config.pipgmFeed !== "publish-off",
        intervalMs: config.pipgmPollMs,
        publishers: {
          PiPGM1: pipgmPublisher("PiPGM1"),
          PiPGM2: pipgmPublisher("PiPGM2"),
          PiPGM3: pipgmPublisher("PiPGM3")
        },
        onError: (id, message) => app.log.warn({ pipelineId: id, err: message }, "piprogram source feed")
      })
    : null;

  const listSources = async (includeHidden = false) => {
    const media = await mediaSnapshot();
    const items = getSources(media.readyPaths, config.previewBaseUrl, { includeHidden });

    // Apply env-configured camera names (PIMATRIX_CAM1_NAME, PIMATRIX_CAM2_NAME, PIMATRIX_CAM3_NAME)
    const camNameById: Record<string, string | undefined> = {
      cam1: config.cam1Name,
      cam2: config.cam2Name,
      cam3: config.cam3Name
    };
    for (const item of items) {
      if (camNameById[item.id]) {
        item.label = camNameById[item.id]!;
      }
    }

    const capture = captureSupervisor.snapshot();
    const hama = items.find((source) => source.id === "hama");
    if (hama && !media.readyPaths.has("hama") && capture.state !== "disabled") {
      if (capture.state === "starting") hama.state = "starting";
      else if (capture.state === "degraded") hama.state = "degraded";
      else if (capture.state === "failed") hama.state = "failed";
    }

    for (const id of PIPROGRAM_PIPELINE_IDS) {
      const snapshot = pipgmSources?.snapshot(id) ?? null;
      const src = items.find((item) => item.id === id);
      if (src && snapshot && !media.readyPaths.has(id) && snapshot.activeItemId !== null) {
        src.state = "live";
        if (!src.preview.url && config.piprogramUrl) {
          src.preview = { available: true, url: `${config.piprogramUrl}${snapshot.stageUrl}` };
        }
      }
    }

    return items;
  };

  const buildCurrentMultiview = async () => {
    const allSources = await listSources(true);
    const pipgmStatusById = new Map<string, MultiviewTilePiPgmStatus>();
    for (const id of PIPROGRAM_PIPELINE_IDS) {
      const snapshot = pipgmSources?.snapshot(id);
      if (snapshot) pipgmStatusById.set(id, { orientation: snapshot.orientation, fadeToBlack: snapshot.fadeToBlack });
    }

    return getMultiview(allSources, multiviewLayout, {
      slotOverrides: multiviewSlotOverrides,
      pipgm3AutoReplace: (pipgmSources?.snapshot("PiPGM3")?.activeItemId ?? null) !== null,
      pipgmStatusById
    });
  };


  const quickOptionStore = new QuickOptionStore(config.quickOptionsFile);
  let quickDeps: QuickOptionDeps;
  const amxControl: AmxControl = {
    quickOptions: () => quickOptionStore.list().map((q) => ({ number: q.number, name: q.name })),
    runQuickOption: async (number) => {
      await applySnapshot(quickDeps, quickOptionStore.getByNumber(number).snapshot);
    },
    program: () => {
      if (!piprogramFeed && !pipgmSources) return "unavailable";
      return piprogramFeed?.isPaused || pipgmSources?.isPaused ? "off" : "on";
    },
    setProgram: async (on) => {
      await Promise.all([piprogramFeed?.setPaused(!on), pipgmSources?.setPaused(!on)]);
      eventBroker.emit({ type: "program", data: { on } });
    }
  };

  const amxListener = config.amxTcpEnabled
    ? new AmxTcpListener({
        control: amxControl,
        host: config.amxTcpHost,
        port: config.amxTcpPort,
        outputStore,
        displayAdapter,
        eventBroker,
        listSources: () => listSources(false),
        onRouteChanged: () => hamaOnDemand.sync(),
        mode: config.mode,
        logger: app.log,
        ...(config.amxAllowedHosts && config.amxAllowedHosts.length > 0
          ? { allowedIps: config.amxAllowedHosts }
          : {})
      })
    : null;

  app.addHook("onReady", async () => {
    hamaOnDemand.sync();
    piprogramFeed?.start();
    pipgmSources?.start();
    atem.start();
    gatewayEvents?.start();
    if (amxListener) {
      await amxListener.start();
    }
    // Restores saved composites in the background; the ATEM may still be connecting.
    compositeService.restore().catch((error: unknown) => {
      app.log.error({ err: error }, "Composite restore failed");
    });
  });

  app.addHook("onClose", async () => {
    gatewayEvents?.stop();
    atem.stop();
    hamaOnDemand.dispose();
    await effectsLayer.close();
    piprogramFeed?.stop();
    pipgmSources?.stop();
    await Promise.all([
      compositeService.close(),
      captureSupervisor.stop(),
      amxListener ? amxListener.stop() : Promise.resolve(),
      displayAdapter.close(),
      fleet?.close() ?? Promise.resolve()
    ]);
  });

  // CORS for the /api/v1 routes, only for origins listed in PIMATRIX_CORS_ORIGINS.
  // Preflights are answered here, before routing, so an OPTIONS request never 404s.
  const corsAllowed = new Set(config.corsOrigins ?? []);
  const corsOriginFor = (origin: string | undefined): string | null => {
    if (!origin || corsAllowed.size === 0) return null;
    return corsAllowed.has(origin) ? origin : null;
  };
  app.addHook("onRequest", async (request, reply) => {
    if (request.method !== "OPTIONS" || !request.url.startsWith("/api/v1/")) return;
    const allowed = corsOriginFor(request.headers.origin);
    if (!allowed) return;
    return reply
      .code(204)
      .header("Access-Control-Allow-Origin", allowed)
      .header("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
      .header("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Api-Key")
      .header("Access-Control-Max-Age", "600")
      .header("Vary", "Origin")
      .send();
  });
  app.addHook("onSend", async (request, reply, payload) => {
    if (!request.url.startsWith("/api/v1/") || reply.hasHeader("Access-Control-Allow-Origin")) return payload;
    const allowed = corsOriginFor(request.headers.origin);
    reply.header("Vary", "Origin");
    if (allowed) reply.header("Access-Control-Allow-Origin", allowed);
    return payload;
  });

  // Access levels (docs/access-levels in piecosystem). `off` serves everything as before.
  // In `on` mode, the LAN operator whitelist still bypasses the check until the rollout's step 7.
  const access = config.access ?? { mode: "off" as const, keys: [] };
  if (access.mode !== "off") {
    app.addHook("onRequest", async (request, reply) => {
      if (request.method === "OPTIONS") return;
      const pattern = request.routeOptions?.url ?? (request.url.split("?")[0] ?? "");
      if (PUBLIC_ROUTES.has(`${request.method} ${pattern}`)) return;
      if (access.mode === "on" && isIpWhitelisted(request.ip, config.authAllowedHosts)) return;
      const decision = decide(request.method, pattern, request.headers.authorization, access.keys);
      if (decision.allowed) return;
      if (access.mode === "log") {
        request.log.warn({ event: "access_would_refuse", route: `${request.method} ${pattern}`, required: decision.required, presented: decision.presented ?? null });
        return;
      }
      return reply.status(decision.status).send({ statusCode: decision.status, error: decision.status === 401 ? "Unauthorized" : "Forbidden" });
    });
  }

  // Authentication hook for control points
  app.addHook("onRequest", async (request, reply) => {
    const method = request.method;
    // Safe read methods and OPTIONS preflights never require auth
    if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
      return;
    }

    const url = request.url.split("?")[0] || "";
    // Only protect /api/v1/ mutating endpoints
    if (!url.startsWith("/api/v1/")) {
      return;
    }

    // Skip auth verification endpoint itself
    if (url === "/api/v1/auth/verify") {
      return;
    }

    // If client IP is whitelisted (LAN operator access), bypass authentication
    if (isIpWhitelisted(request.ip, config.authAllowedHosts)) {
      return;
    }

    // If no credentials configured, allow control in open development mode. In `on` mode the level keys decide.
    if (!config.apiKey || access.mode === "on") {
      return;
    }

    // Extract token from Bearer or x-api-key header (query-string tokens leak into logs)
    const authHeader = request.headers.authorization;
    let token: string | undefined;
    if (authHeader && authHeader.startsWith("Bearer ")) {
      token = authHeader.slice(7).trim();
    } else if (typeof request.headers["x-api-key"] === "string") {
      token = request.headers["x-api-key"].trim();
    }

    // All other control points: verify apiKey
    if (config.apiKey && token !== config.apiKey) {
      return reply.status(401).send({
        statusCode: 401,
        error: "Unauthorized",
        message: "Valid API key or Bearer token required for control operations"
      });
    }
  });

  app.get("/api/v1/auth/status", async (request) => {
    const clientIp = request.ip;
    const isWhitelisted = isIpWhitelisted(clientIp, config.authAllowedHosts);
    // The MediaMTX password is only for operators: LAN clients, open mode or a valid key.
    const presented = request.headers.authorization?.startsWith("Bearer ")
      ? request.headers.authorization.slice(7).trim()
      : typeof request.headers["x-api-key"] === "string"
        ? request.headers["x-api-key"].trim()
        : undefined;
    const isOperator = isWhitelisted || !config.apiKey || presented === config.apiKey;
    return {
      authRequired: Boolean(config.apiKey),
      isWhitelisted,
      clientIp,
      mediaMtxPassword: isOperator ? (config.mediaMtxPassword ?? null) : null
    };
  });

  app.post("/api/v1/auth/verify", async (request, reply) => {
    const clientIp = request.ip;
    const isWhitelisted = isIpWhitelisted(clientIp, config.authAllowedHosts);
    if (isWhitelisted) {
      return { valid: true, authRequired: Boolean(config.apiKey), isWhitelisted: true, clientIp };
    }
    if (!config.apiKey) {
      return { valid: true, authRequired: false, isWhitelisted: false, clientIp };
    }
    const body = (request.body as { key?: string }) ?? {};
    const authHeader = request.headers.authorization;
    const token = body.key?.trim() ||
      (authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : undefined) ||
      (typeof request.headers["x-api-key"] === "string" ? request.headers["x-api-key"].trim() : undefined);

    if (token === config.apiKey) {
      return { valid: true, authRequired: true, isWhitelisted: false, clientIp };
    }
    return reply.status(401).send({
      statusCode: 401,
      valid: false,
      error: "Unauthorized",
      message: "Invalid API key"
    });
  });

  // Expose services on Fastify instance for test inspections if needed
  (app as unknown as { amxListener?: AmxTcpListener | null }).amxListener = amxListener;
  (app as unknown as { eventBroker: PiMatrixEventBroker }).eventBroker = eventBroker;
  (app as unknown as { effectsStore: EffectsStore }).effectsStore = effectsStore;
  (app as unknown as { captureSupervisor: StreamSupervisor }).captureSupervisor = captureSupervisor;

  app.get("/health", async () => ({ status: "ok", service: "pimatrix" }));

  app.get("/ready", async (_request, reply) => {
    const media = await mediaStatus();
    return reply.code(200).send({
      ready: true,
      mode: config.mode,
      checks: {
        api: "ready",
        media,
        capture: captureStatus(),
        display: displayAdapter.getStatus()
      }
    });
  });

  // Which Pi HDMI output reaches an Atlona output (default: the PA lane, output 1). Routes come from pigateway.
  app.get<{ Querystring: { atlonaOutput?: string } }>("/api/v1/sound-output", async (request, reply) => {
    const asked = request.query.atlonaOutput === undefined ? config.paAtlonaOutput : Number(request.query.atlonaOutput);
    if (!Number.isInteger(asked) || asked < 1 || asked > 8) {
      return reply.code(422).send({ error: { code: "INVALID_ATLONA_OUTPUT", message: "atlonaOutput must be a whole number from 1 to 8" } });
    }
    if (!gateway) {
      return reply.code(503).send({ error: { code: "GATEWAY_NOT_CONFIGURED", message: "the Atlona route comes from pigateway; set PIMATRIX_GATEWAY_URL" } });
    }
    try {
      const matrix = await gateway.json<{ routes?: Record<string, number | null> }>("GET", "/api/v1/matrix", undefined, 4000);
      return soundOutputReport(matrix.routes ?? {}, config.atlonaInputs, config.paAtlonaOutput, asked);
    } catch (err) {
      return reply.code(502).send({ error: { code: "GATEWAY_UNAVAILABLE", message: err instanceof Error ? err.message : "pigateway request failed" } });
    }
  });

  app.get("/api/v1/status", async () => {
    const visibleSources = await listSources(false);
    const [media, fffleet] = await Promise.all([mediaStatus(), fleetDetails()]);
    return {
      apiVersion: "v1",
      service: "pimatrix",
      mode: config.mode,
      status: "running",
      integrations: {
        mediaMtx: media,
        fffleet: fffleet.status,
        capture: captureStatus(),
        display: displayAdapter.getStatus(),
        gateway: gateway ? "configured" : "not-configured"
      },
      managedStreams: { hama: captureSupervisor.snapshot() },
      fps: computeCurrentFps(),
      system: sampleSystemMetrics(),
      fffleet,
      counts: {
        sources: visibleSources.length,
        outputs: outputStore.list().length,
        pipgmSources: PIPROGRAM_PIPELINE_IDS.filter((id) => pipgmSources?.snapshot(id)).length
      }
    };
  });

  app.get("/api/v1/telemetry", async () => {
    const [media, fffleet] = await Promise.all([mediaSnapshot(), fleetDetails()]);
    return {
      apiVersion: "v1",
      service: "pimatrix",
      mode: config.mode,
      timestamp: new Date().toISOString(),
      fps: computeCurrentFps(),
      system: sampleSystemMetrics(),
      fffleet,
      mediaMtx: {
        status: !media.configured ? "not-configured" : media.connected ? "connected" : "unavailable",
        readyPaths: [...media.readyPaths]
      }
    };
  });

  app.get<{ Querystring: { includeHidden?: string } }>("/api/v1/sources", async (request) => {
    const includeHidden = request.query?.includeHidden === "true";
    const items = await listSources(includeHidden);
    return {
      items: items.map(({ id, label, kind, state, preview }) => ({
        id,
        label,
        kind,
        state,
        preview
      }))
    };
  });

  app.get<{ Params: { sourceId: string } }>("/api/v1/sources/:sourceId", async (request, reply) => {
    const source = (await listSources(true)).find((item) => item.id === request.params.sourceId);
    if (!source) {
      return reply.code(404).send({
        error: { code: "SOURCE_NOT_FOUND", message: `Unknown source ID: ${request.params.sourceId}` }
      });
    }
    return {
      id: source.id,
      label: source.label,
      kind: source.kind,
      state: source.state,
      preview: source.preview
    };
  });

  /**
   * After a source's effects changed: restart Hama's capture (its filter is applied there),
   * bring the effects layer's processes in line, and re-apply every route and live composite
   * that reads the source when its MediaMTX path changed.
   */
  async function afterEffectsChange(sourceId: SourceId): Promise<void> {
    if (sourceId === "hama" && captureSupervisor.snapshot().state === "running") {
      void captureSupervisor.restart().catch(() => undefined);
    }
    try {
      await effectsLayer.sync(sourceId);
      for (const output of outputStore.list()) {
        if (output.desiredSource === sourceId) await routeOutput(output.id, sourceId);
      }
      compositeService.refreshLive(sourceId);
    } catch (error) {
      app.log.warn({ sourceId, err: error instanceof Error ? error.message : String(error) }, "effects layer sync failed");
    }
  }

  /** Sets an output's route: store, display adapter, event stream and Hama on demand. */
  async function routeOutput(outputId: OutputId, sourceId: SourceId | null): Promise<OutputSnapshot | undefined> {
    const output = outputStore.setDesiredSource(outputId, sourceId);
    if (!output) return undefined;
    const observed = await displayAdapter.applyRoute(outputId, sourceId);
    outputStore.setObservedState(outputId, observed.observedSource, observed.state);
    const current = outputStore.get(outputId) ?? output;
    eventBroker.emit({ type: "output", data: { output: current } });
    hamaOnDemand.sync();
    return current;
  }

  app.get("/api/v1/outputs", async () => ({ items: outputStore.list() }));

  app.put<{ Params: { outputId: string }; Body: { sourceId?: unknown } }>(
    "/api/v1/outputs/:outputId/source",
    async (request, reply) => {
      if (!Object.prototype.hasOwnProperty.call(request.body ?? {}, "sourceId")) {
        return reply.code(422).send({
          error: { code: "SOURCE_REQUIRED", message: "Request body must include sourceId (or null to clear)" }
        });
      }
      const requestedSource = request.body.sourceId;
      const isValidLogicalSource =
        requestedSource === "multiview" ||
        (typeof requestedSource === "string" &&
          sourceDefinitions.some((source) => source.id === requestedSource));

      if (requestedSource !== null && !isValidLogicalSource) {
        return reply.code(422).send({
          error: { code: "INVALID_SOURCE", message: "sourceId must be a known logical source ID or null" }
        });
      }

      const current = await routeOutput(request.params.outputId as OutputId, requestedSource as SourceId | null);
      if (!current) {
        return reply.code(404).send({
          error: { code: "OUTPUT_NOT_FOUND", message: `Unknown output ID: ${request.params.outputId}` }
        });
      }
      return reply.code(202).send(current);
    }
  );

  // Network Stream Out (RTSP) assignment & stream control endpoints
  app.get("/api/v1/outputs/rtsp", async () => rtspOutState);

  app.put<{
    Body: {
      sourceId?: unknown;
      layout?: unknown;
      quality?: unknown;
      resolution?: unknown;
      bitrateKbps?: unknown;
    };
  }>("/api/v1/outputs/rtsp/source", async (request, reply) => {
    if (!Object.prototype.hasOwnProperty.call(request.body ?? {}, "sourceId")) {
      return reply.code(422).send({
        error: { code: "SOURCE_REQUIRED", message: "Request body must include sourceId (or null to clear)" }
      });
    }
    const requestedSource = request.body.sourceId;
    const isValidLogicalSource =
      requestedSource === "multiview" ||
      (typeof requestedSource === "string" &&
        sourceDefinitions.some((source) => source.id === requestedSource));

    if (requestedSource !== null && !isValidLogicalSource) {
      return reply.code(422).send({
        error: { code: "INVALID_SOURCE", message: "sourceId must be a known logical source ID, 'multiview', or null" }
      });
    }

    const layoutRaw = request.body?.layout;
    if (
      layoutRaw !== undefined &&
      layoutRaw !== "landscape" &&
      layoutRaw !== "portrait"
    ) {
      return reply.code(422).send({
        error: { code: "INVALID_LAYOUT", message: "layout must be 'landscape' or 'portrait'" }
      });
    }

    const qualityRaw = request.body?.quality;
    if (qualityRaw !== undefined && qualityRaw !== "preview" && qualityRaw !== "full") {
      return reply.code(422).send({
        error: { code: "INVALID_QUALITY", message: "quality must be 'preview' or 'full'" }
      });
    }

    const resolutionRaw = request.body?.resolution;
    if (resolutionRaw !== undefined && typeof resolutionRaw !== "string") {
      return reply.code(422).send({
        error: { code: "INVALID_RESOLUTION", message: "resolution must be a string (e.g. '1920x1080' or '640x360')" }
      });
    }

    const bitrateRaw = request.body?.bitrateKbps !== undefined ? Number(request.body.bitrateKbps) : undefined;
    if (bitrateRaw !== undefined && (!Number.isFinite(bitrateRaw) || bitrateRaw < 100 || bitrateRaw > 50000)) {
      return reply.code(422).send({
        error: { code: "INVALID_BITRATE", message: "bitrateKbps must be between 100 and 50000" }
      });
    }

    const previousSource = rtspOutState.sourceId;
    rtspOutState = {
      ...rtspOutState,
      sourceId: (requestedSource as string | null) ?? "rtmp1",
      ...(layoutRaw !== undefined ? { layout: layoutRaw } : {}),
      ...(qualityRaw !== undefined ? { quality: qualityRaw } : {}),
      ...(resolutionRaw !== undefined ? { resolution: resolutionRaw } : {}),
      ...(bitrateRaw !== undefined ? { bitrateKbps: bitrateRaw } : {})
    };

    eventBroker.emit({
      type: "rtsp",
      data: { ...rtspOutState }
    });

    hamaOnDemand.sync();
    if (rtspOutState.streaming) {
      if (previousSource && previousSource !== rtspOutState.sourceId && effectsStore.get(previousSource as SourceId)) {
        void afterEffectsChange(previousSource as SourceId);
      }
      if (effectsStore.get(rtspOutState.sourceId as SourceId)) {
        void afterEffectsChange(rtspOutState.sourceId as SourceId);
      }
    }
    return reply.code(200).send(rtspOutState);
  });

  app.post<{ Body: { streaming?: unknown; toggle?: unknown } }>(
    "/api/v1/outputs/rtsp/stream",
    async (request, reply) => {
      const body = request.body ?? {};
      if (body.streaming !== undefined && typeof body.streaming !== "boolean") {
        return reply.code(422).send({
          error: { code: "INVALID_STREAMING_VALUE", message: "streaming must be a boolean" }
        });
      }
      if (body.toggle !== undefined && typeof body.toggle !== "boolean") {
        return reply.code(422).send({
          error: { code: "INVALID_TOGGLE_VALUE", message: "toggle must be a boolean" }
        });
      }

      const nextStreaming =
        typeof body.streaming === "boolean"
          ? body.streaming
          : body.toggle === true
            ? !rtspOutState.streaming
            : !rtspOutState.streaming;

      const previousStreaming = rtspOutState.streaming;
      rtspOutState = {
        ...rtspOutState,
        streaming: nextStreaming
      };

      eventBroker.emit({
        type: "rtsp",
        data: { ...rtspOutState }
      });

      hamaOnDemand.sync();
      if (nextStreaming !== previousStreaming && effectsStore.get(rtspOutState.sourceId as SourceId)) {
        void afterEffectsChange(rtspOutState.sourceId as SourceId);
      }
      return reply.code(200).send(rtspOutState);
    }
  );

  app.get("/multiview", async (_request, reply) => {
    const mv = await buildCurrentMultiview();
    const html = renderMultiviewHtml(mv, config.previewBaseUrl, effectsStore.list());
    return reply.type("text/html; charset=utf-8").send(html);
  });

  app.get("/api/v1/outputs/multiview", async () => {
    return buildCurrentMultiview();
  });

  app.put<{ Body: { layout?: unknown } }>(
    "/api/v1/outputs/multiview/layout",
    async (request, reply) => {
      const layout = String(request.body?.layout ?? "");
      if (!["auto", "landscape", "portrait"].includes(layout)) {
        return reply.code(422).send({
          error: { code: "INVALID_LAYOUT", message: "layout must be 'auto', 'landscape', or 'portrait'" }
        });
      }
      multiviewLayout = layout as MultiviewLayoutMode;
      return buildCurrentMultiview();
    }
  );

  app.put<{
    Body: { slotIndex?: unknown; replaceSourceId?: unknown; sourceId?: unknown };
  }>("/api/v1/outputs/multiview/slot", async (request, reply) => {
    const body = request.body ?? {};
    const requestedSource = body.sourceId;

    if (
      requestedSource !== null &&
      (typeof requestedSource !== "string" ||
        !sourceDefinitions.some((s) => s.id === requestedSource))
    ) {
      return reply.code(422).send({
        error: {
          code: "INVALID_SOURCE",
          message: "sourceId must be a valid SourceId (e.g. PiPGM3) or null to reset slot"
        }
      });
    }

    let slotIdx = -1;
    if (body.slotIndex !== undefined) {
      const parsedIdx = Number(body.slotIndex);
      if (!Number.isInteger(parsedIdx) || parsedIdx < 0 || parsedIdx > 7) {
        return reply.code(422).send({
          error: { code: "INVALID_SLOT_INDEX", message: "slotIndex must be an integer between 0 and 7" }
        });
      }
      slotIdx = parsedIdx;
    } else if (typeof body.replaceSourceId === "string") {
      slotIdx = multiviewSourceOrder.indexOf(body.replaceSourceId as SourceId);
      if (slotIdx < 0) {
        return reply.code(422).send({
          error: {
            code: "INVALID_REPLACE_SOURCE",
            message: `Source ${body.replaceSourceId} is not one of the 8 default multiview slots`
          }
        });
      }
    } else {
      return reply.code(422).send({
        error: {
          code: "SLOT_TARGET_REQUIRED",
          message: "Provide either slotIndex (0-7) or replaceSourceId (e.g. 'cam3')"
        }
      });
    }

    if (requestedSource === null) {
      multiviewSlotOverrides.delete(slotIdx);
    } else {
      multiviewSlotOverrides.set(slotIdx, requestedSource as SourceId);
    }

    return reply.code(200).send(await buildCurrentMultiview());
  });

  app.get("/api/v1/events", async (request, reply) => {
    reply.raw.setHeader("Content-Type", "text/event-stream");
    reply.raw.setHeader("Cache-Control", "no-cache, no-transform");
    reply.raw.setHeader("Connection", "keep-alive");
    reply.raw.setHeader("X-Accel-Buffering", "no");

    reply.raw.write(
      `event: ready\ndata: ${JSON.stringify({ status: "connected", time: new Date().toISOString() })}\n\n`
    );

    const unsubscribe = eventBroker.subscribe((event) => {
      try {
        reply.raw.write(`event: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`);
      } catch {
        // Socket closed
      }
    });

    const heartbeat = setInterval(() => {
      try {
        reply.raw.write(": keep-alive\n\n");
      } catch {
        clearInterval(heartbeat);
        unsubscribe();
      }
    }, 15000);

    request.raw.on("close", () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  });

  // =========================================================================
  // Atlona Matrix State, Safety Lock, and Crosspoint Routing
  registerGatewayProxy(app, gateway);

  // Effects Pipelines
  app.get<{ Querystring: { includeHidden?: string } }>("/api/v1/effects", async (request) => {
    const includeHidden = request.query?.includeHidden === "true";
    const items = effectsStore.list().filter((e) => {
      if (e.sourceId === "PiPGM3" && !includeHidden) {
        return false;
      }
      return true;
    });
    return { items };
  });

  app.get<{ Params: { sourceId: string } }>("/api/v1/sources/:sourceId/effects", async (request, reply) => {
    const sourceId = request.params.sourceId as SourceId;
    if (!sourceDefinitions.some((s) => s.id === sourceId)) {
      return reply.code(404).send({
        error: { code: "SOURCE_NOT_FOUND", message: `Unknown source ID: ${request.params.sourceId}` }
      });
    }
    const effects = effectsStore.get(sourceId);
    return reply.code(200).send(effects);
  });

  const validAspectRatios = new Set(["16:9", "9:16", "16:10", "10:16", "4:3", "1:1", "free"]);

  app.put<{
    Params: { sourceId: string };
    Body: {
      enabled?: unknown;
      x?: unknown;
      y?: unknown;
      width?: unknown;
      height?: unknown;
      sourceWidth?: unknown;
      sourceHeight?: unknown;
      aspectRatio?: unknown;
      lockedAspectRatio?: unknown;
    };
  }>("/api/v1/sources/:sourceId/effects/crop", async (request, reply) => {
    const sourceId = request.params.sourceId as SourceId;
    if (!sourceDefinitions.some((s) => s.id === sourceId)) {
      return reply.code(404).send({
        error: { code: "SOURCE_NOT_FOUND", message: `Unknown source ID: ${request.params.sourceId}` }
      });
    }

    const body = request.body ?? {};
    const updates: Partial<CropSettings> = {};

    if (body.enabled !== undefined) {
      if (typeof body.enabled !== "boolean") {
        return reply.code(422).send({
          error: { code: "INVALID_CROP_PROPERTY", message: "enabled must be a boolean" }
        });
      }
      updates.enabled = body.enabled;
    }

    if (body.x !== undefined) {
      const x = Number(body.x);
      if (!Number.isFinite(x) || x < 0) {
        return reply.code(422).send({
          error: { code: "INVALID_CROP_BOUNDS", message: "x must be a non-negative number" }
        });
      }
      updates.x = x;
    }

    if (body.y !== undefined) {
      const y = Number(body.y);
      if (!Number.isFinite(y) || y < 0) {
        return reply.code(422).send({
          error: { code: "INVALID_CROP_BOUNDS", message: "y must be a non-negative number" }
        });
      }
      updates.y = y;
    }

    if (body.width !== undefined) {
      const width = Number(body.width);
      if (!Number.isFinite(width) || width <= 0) {
        return reply.code(422).send({
          error: { code: "INVALID_CROP_BOUNDS", message: "width must be a positive number" }
        });
      }
      updates.width = width;
    }

    if (body.height !== undefined) {
      const height = Number(body.height);
      if (!Number.isFinite(height) || height <= 0) {
        return reply.code(422).send({
          error: { code: "INVALID_CROP_BOUNDS", message: "height must be a positive number" }
        });
      }
      updates.height = height;
    }

    if (body.sourceWidth !== undefined) {
      const sw = Number(body.sourceWidth);
      if (!Number.isFinite(sw) || sw < 16) {
        return reply.code(422).send({
          error: { code: "INVALID_CROP_BOUNDS", message: "sourceWidth must be a positive number >= 16" }
        });
      }
      updates.sourceWidth = sw;
    }

    if (body.sourceHeight !== undefined) {
      const sh = Number(body.sourceHeight);
      if (!Number.isFinite(sh) || sh < 16) {
        return reply.code(422).send({
          error: { code: "INVALID_CROP_BOUNDS", message: "sourceHeight must be a positive number >= 16" }
        });
      }
      updates.sourceHeight = sh;
    }

    if (body.aspectRatio !== undefined) {
      const ar = String(body.aspectRatio);
      if (!validAspectRatios.has(ar)) {
        return reply.code(422).send({
          error: {
            code: "INVALID_ASPECT_RATIO",
            message: `aspectRatio must be one of: ${[...validAspectRatios].join(", ")}`
          }
        });
      }
      updates.aspectRatio = ar as AspectRatioPreset;
    }

    if (body.lockedAspectRatio !== undefined) {
      if (typeof body.lockedAspectRatio !== "boolean") {
        return reply.code(422).send({
          error: { code: "INVALID_CROP_PROPERTY", message: "lockedAspectRatio must be a boolean" }
        });
      }
      updates.lockedAspectRatio = body.lockedAspectRatio;
    }

    const updated = effectsStore.updateCrop(sourceId, updates);
    if (!updated) {
      return reply.code(404).send({
        error: { code: "SOURCE_NOT_FOUND", message: `Unknown source ID: ${request.params.sourceId}` }
      });
    }

    eventBroker.emit({
      type: "effects",
      data: { sourceId, effects: updated }
    });

    void afterEffectsChange(sourceId);

    return reply.code(200).send(updated);
  });

  // Hama capture: status and explicit start/stop (see openapi/openapi.yaml, "Hama capture").
  const hamaCaptureStatus = () => {
    const capture = captureSupervisor.snapshot();
    const demand = hamaOnDemand.demand();
    return {
      enabled: config.hamaEnabled,
      state: capture.state,
      demand,
      idleGraceSeconds: config.hamaIdleGraceMs / 1000,
      device: config.hamaDevice,
      width: hamaConfig().hamaWidth ?? null,
      height: hamaConfig().hamaHeight ?? null,
      inputFormat: hamaConfig().hamaInputFormat ?? null,
      frameRate: hamaConfig().hamaFrameRate ?? null,
      videoCodec: hamaConfig().hamaVideoCodec ?? null,
      jobId: capture.jobId,
      attempt: capture.attempt,
      lastError: capture.lastError
    };
  };

  const hamaSettingsView = () => {
    const e = hamaConfig();
    return {
      overrides: hamaSettings.get(),
      effective: {
        inputFormat: e.hamaInputFormat ?? null,
        width: e.hamaWidth ?? null,
        height: e.hamaHeight ?? null,
        frameRate: e.hamaFrameRate ?? null,
        videoCodec: e.hamaVideoCodec ?? null
      }
    };
  };

  /** A running capture picks the new settings up at once; an idle one at its next start. */
  const applyHamaSettings = async () => {
    if (captureSupervisor.snapshot().state === "running") {
      void captureSupervisor.restart().catch(() => undefined);
    }
  };

  app.get("/api/v1/sources/hama/capture", async () => hamaCaptureStatus());

  app.get("/api/v1/sources/hama/capture/settings", async () => hamaSettingsView());

  app.put("/api/v1/sources/hama/capture/settings", async (request, reply) => {
    let patch;
    try {
      patch = parseHamaPatch(request.body);
    } catch (error) {
      return reply.code(422).send({ error: { code: "INVALID_SETTINGS", message: error instanceof Error ? error.message : String(error) } });
    }
    const candidate = hamaSettings.effective(config, patch);
    if (Boolean(candidate.hamaWidth) !== Boolean(candidate.hamaHeight)) {
      return reply.code(422).send({ error: { code: "INVALID_SETTINGS", message: "width and height must be set together" } });
    }
    const next = hamaSettings.update(patch);
    await applyHamaSettings();
    return reply.code(200).send({ ...hamaSettingsView(), saved: next });
  });

  app.delete("/api/v1/sources/hama/capture/settings", async (_request, reply) => {
    hamaSettings.reset();
    await applyHamaSettings();
    return reply.code(200).send(hamaSettingsView());
  });

  app.post("/api/v1/sources/hama/capture/start", async (_request, reply) => {
    if (!config.hamaEnabled) {
      return reply.code(409).send({
        error: { code: "CAPTURE_DISABLED", message: "Hama capture is off; set PIMATRIX_HAMA_ENABLED=true" }
      });
    }
    hamaOnDemand.startManual();
    return reply.code(202).send(hamaCaptureStatus());
  });

  app.post<{ Querystring: { force?: string } }>("/api/v1/sources/hama/capture/stop", async (request, reply) => {
    if (!config.hamaEnabled) {
      return reply.code(409).send({
        error: { code: "CAPTURE_DISABLED", message: "Hama capture is off; set PIMATRIX_HAMA_ENABLED=true" }
      });
    }
    const demand = hamaOnDemand.demand();
    const inUse = demand.routed || demand.relayed;
    if (inUse && request.query.force !== "1") {
      return reply.code(409).send({
        error: {
          code: "CAPTURE_IN_USE",
          message: "Hama is routed or relayed; route it elsewhere first, or stop with ?force=1"
        }
      });
    }
    await hamaOnDemand.stopNow();
    return reply.code(200).send(hamaCaptureStatus());
  });

  const validPresets = new Set([
    "force-vertical-9-16",
    "force-vertical-10-16",
    "force-landscape-16-9",
    "force-landscape-16-10",
    "center",
    "reset"
  ]);

  app.post<{
    Params: { sourceId: string };
    Body: { preset?: unknown };
  }>("/api/v1/sources/:sourceId/effects/crop/preset", async (request, reply) => {
    const sourceId = request.params.sourceId as SourceId;
    if (!sourceDefinitions.some((s) => s.id === sourceId)) {
      return reply.code(404).send({
        error: { code: "SOURCE_NOT_FOUND", message: `Unknown source ID: ${request.params.sourceId}` }
      });
    }

    const preset = String(request.body?.preset ?? "");
    if (!validPresets.has(preset)) {
      return reply.code(422).send({
        error: {
          code: "INVALID_PRESET",
          message: `preset must be one of: ${[...validPresets].join(", ")}`
        }
      });
    }

    const updated = effectsStore.applyPreset(sourceId, preset as CropPresetAction);
    if (!updated) {
      return reply.code(404).send({
        error: { code: "SOURCE_NOT_FOUND", message: `Unknown source ID: ${request.params.sourceId}` }
      });
    }

    eventBroker.emit({
      type: "effects",
      data: { sourceId, effects: updated }
    });

    void afterEffectsChange(sourceId);

    return reply.code(200).send(updated);
  });

  const validMoveDirections = new Set(["left", "right", "up", "down", "center"]);

  app.post<{
    Params: { sourceId: string };
    Body: { direction?: unknown; delta?: unknown };
  }>("/api/v1/sources/:sourceId/effects/crop/move", async (request, reply) => {
    const sourceId = request.params.sourceId as SourceId;
    if (!sourceDefinitions.some((s) => s.id === sourceId)) {
      return reply.code(404).send({
        error: { code: "SOURCE_NOT_FOUND", message: `Unknown source ID: ${request.params.sourceId}` }
      });
    }

    const direction = String(request.body?.direction ?? "");
    if (!validMoveDirections.has(direction)) {
      return reply.code(422).send({
        error: {
          code: "INVALID_DIRECTION",
          message: `direction must be one of: ${[...validMoveDirections].join(", ")}`
        }
      });
    }

    const delta = request.body?.delta !== undefined ? Number(request.body.delta) : undefined;
    if (delta !== undefined && (!Number.isFinite(delta) || delta <= 0)) {
      return reply.code(422).send({
        error: { code: "INVALID_DELTA", message: "delta must be a positive number" }
      });
    }

    const updated = effectsStore.moveCrop(sourceId, direction as MoveDirection, delta);
    if (!updated) {
      return reply.code(404).send({
        error: { code: "SOURCE_NOT_FOUND", message: `Unknown source ID: ${request.params.sourceId}` }
      });
    }

    eventBroker.emit({
      type: "effects",
      data: { sourceId, effects: updated }
    });

    void afterEffectsChange(sourceId);

    return reply.code(200).send(updated);
  });

  const validResizeActions = new Set(["in", "out"]);

  app.post<{
    Params: { sourceId: string };
    Body: { action?: unknown; factor?: unknown };
  }>("/api/v1/sources/:sourceId/effects/crop/resize", async (request, reply) => {
    const sourceId = request.params.sourceId as SourceId;
    if (!sourceDefinitions.some((s) => s.id === sourceId)) {
      return reply.code(404).send({
        error: { code: "SOURCE_NOT_FOUND", message: `Unknown source ID: ${request.params.sourceId}` }
      });
    }

    const action = String(request.body?.action ?? "");
    if (!validResizeActions.has(action)) {
      return reply.code(422).send({
        error: { code: "INVALID_ACTION", message: "action must be 'in' or 'out'" }
      });
    }

    const factor = request.body?.factor !== undefined ? Number(request.body.factor) : undefined;
    if (factor !== undefined && (!Number.isFinite(factor) || factor <= 0 || factor >= 1)) {
      return reply.code(422).send({
        error: { code: "INVALID_FACTOR", message: "factor must be a number between 0 and 1" }
      });
    }

    const updated = effectsStore.resizeCrop(sourceId, action as "in" | "out", factor);
    if (!updated) {
      return reply.code(404).send({
        error: { code: "SOURCE_NOT_FOUND", message: `Unknown source ID: ${request.params.sourceId}` }
      });
    }

    eventBroker.emit({
      type: "effects",
      data: { sourceId, effects: updated }
    });

    void afterEffectsChange(sourceId);

    return reply.code(200).send(updated);
  });

  const validRotations = new Set([0, 90, 180, 270]);

  app.post<{
    Params: { sourceId: string };
    Body: { rotation?: unknown };
  }>("/api/v1/sources/:sourceId/effects/rotation", async (request, reply) => {
    const sourceId = request.params.sourceId as SourceId;
    if (!sourceDefinitions.some((s) => s.id === sourceId)) {
      return reply.code(404).send({
        error: { code: "SOURCE_NOT_FOUND", message: `Unknown source ID: ${request.params.sourceId}` }
      });
    }

    const rotation = Number(request.body?.rotation);
    if (!validRotations.has(rotation)) {
      return reply.code(422).send({
        error: { code: "INVALID_ROTATION", message: "rotation must be 0, 90, 180, or 270" }
      });
    }

    const updated = effectsStore.setRotation(sourceId, rotation as RotationDegrees);
    if (!updated) {
      return reply.code(404).send({
        error: { code: "SOURCE_NOT_FOUND", message: `Unknown source ID: ${request.params.sourceId}` }
      });
    }

    eventBroker.emit({
      type: "effects",
      data: { sourceId, effects: updated }
    });

    void afterEffectsChange(sourceId);

    return reply.code(200).send(updated);
  });

  // Input-specific Fade to Black (FTB) and Mute endpoints
  app.post<{
    Params: { sourceId: string };
    Body: { fadeToBlack?: unknown; toggle?: unknown; durationMs?: unknown; sync?: unknown };
  }>("/api/v1/sources/:sourceId/effects/ftb", async (request, reply) => {
    const sourceId = request.params.sourceId as SourceId;
    if (!sourceDefinitions.some((s) => s.id === sourceId)) {
      return reply.code(404).send({
        error: { code: "SOURCE_NOT_FOUND", message: `Unknown source ID: ${request.params.sourceId}` }
      });
    }

    const body = request.body ?? {};
    if (body.fadeToBlack !== undefined && typeof body.fadeToBlack !== "boolean") {
      return reply.code(422).send({
        error: { code: "INVALID_FTB_VALUE", message: "fadeToBlack must be a boolean" }
      });
    }
    if (body.toggle !== undefined && typeof body.toggle !== "boolean") {
      return reply.code(422).send({
        error: { code: "INVALID_TOGGLE_VALUE", message: "toggle must be a boolean" }
      });
    }

    const current = effectsStore.get(sourceId);
    const nextFtb =
      typeof body.fadeToBlack === "boolean"
        ? body.fadeToBlack
        : body.toggle === true
          ? !(current?.fadeToBlack ?? false)
          : !(current?.fadeToBlack ?? false);

    const updated = effectsStore.setFadeToBlack(sourceId, { fadeToBlack: nextFtb });
    if (!updated) {
      return reply.code(404).send({
        error: { code: "SOURCE_NOT_FOUND", message: `Unknown source ID: ${request.params.sourceId}` }
      });
    }

    eventBroker.emit({
      type: "effects",
      data: { sourceId, effects: updated }
    });

    void afterEffectsChange(sourceId);

    return reply.code(200).send(updated);
  });

  app.post<{
    Params: { sourceId: string };
    Body: { muted?: unknown; toggle?: unknown; sync?: unknown };
  }>("/api/v1/sources/:sourceId/effects/mute", async (request, reply) => {
    const sourceId = request.params.sourceId as SourceId;
    if (!sourceDefinitions.some((s) => s.id === sourceId)) {
      return reply.code(404).send({
        error: { code: "SOURCE_NOT_FOUND", message: `Unknown source ID: ${request.params.sourceId}` }
      });
    }

    const body = request.body ?? {};
    if (body.muted !== undefined && typeof body.muted !== "boolean") {
      return reply.code(422).send({
        error: { code: "INVALID_MUTE_VALUE", message: "muted must be a boolean" }
      });
    }
    if (body.toggle !== undefined && typeof body.toggle !== "boolean") {
      return reply.code(422).send({
        error: { code: "INVALID_TOGGLE_VALUE", message: "toggle must be a boolean" }
      });
    }

    const current = effectsStore.get(sourceId);
    const nextMuted =
      typeof body.muted === "boolean"
        ? body.muted
        : body.toggle === true
          ? !(current?.muted ?? false)
          : !(current?.muted ?? false);

    const updated = effectsStore.setMuted(sourceId, { muted: nextMuted });
    if (!updated) {
      return reply.code(404).send({
        error: { code: "SOURCE_NOT_FOUND", message: `Unknown source ID: ${request.params.sourceId}` }
      });
    }

    eventBroker.emit({
      type: "effects",
      data: { sourceId, effects: updated }
    });

    return reply.code(200).send(updated);
  });

  // Output effects mapping
  app.get<{ Params: { outputId: string } }>("/api/v1/outputs/:outputId/effects", async (request, reply) => {
    const output = outputStore.get(request.params.outputId as OutputId);
    if (!output) {
      return reply.code(404).send({
        error: { code: "OUTPUT_NOT_FOUND", message: `Unknown output ID: ${request.params.outputId}` }
      });
    }

    const activeSource = output.observedSource ?? output.desiredSource;
    if (!activeSource) {
      return reply.code(200).send({
        outputId: output.id,
        sourceId: null,
        effects: null,
        message: "No source currently routed to this output"
      });
    }

    const effects = effectsStore.get(activeSource);
    return reply.code(200).send({
      outputId: output.id,
      sourceId: activeSource,
      effects
    });
  });

  app.put<{
    Params: { outputId: string };
    Body: {
      enabled?: unknown;
      x?: unknown;
      y?: unknown;
      width?: unknown;
      height?: unknown;
      sourceWidth?: unknown;
      sourceHeight?: unknown;
      aspectRatio?: unknown;
      lockedAspectRatio?: unknown;
    };
  }>("/api/v1/outputs/:outputId/effects/crop", async (request, reply) => {
    const output = outputStore.get(request.params.outputId as OutputId);
    if (!output) {
      return reply.code(404).send({
        error: { code: "OUTPUT_NOT_FOUND", message: `Unknown output ID: ${request.params.outputId}` }
      });
    }

    const activeSource = output.observedSource ?? output.desiredSource;
    if (!activeSource) {
      return reply.code(422).send({
        error: { code: "OUTPUT_NOT_ROUTED", message: "Output is not routed to any source" }
      });
    }

    return app.inject({
      method: "PUT",
      url: `/api/v1/sources/${activeSource}/effects/crop`,
      payload: request.body
    }).then((res) => reply.code(res.statusCode).send(JSON.parse(res.payload)));
  });

  quickDeps = {
    store: quickOptionStore,
    outputStore,
    effectsStore,
    compositeService,
    routeOutput: (outputId, sourceId) => routeOutput(outputId, sourceId as SourceId | null),
    effectsChanged: (sourceId, effects) => {
      eventBroker.emit({ type: "effects", data: { sourceId, effects } });
      void afterEffectsChange(sourceId);
    }
  };
  registerQuickOptionRoutes(app, quickDeps);

  app.setNotFoundHandler(async (request, reply) =>
    reply.code(404).send({
      error: { code: "NOT_FOUND", message: `No route for ${request.method} ${request.url}` }
    })
  );

  return app;
}
