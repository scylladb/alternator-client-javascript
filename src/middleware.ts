/*
 * Copyright ScyllaDB, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { HttpRequest } from "@smithy/protocol-http";
import type {
  BuildMiddleware,
  FinalizeRequestMiddleware,
  HandlerExecutionContext,
} from "@smithy/types";
import { applyResponseEncodingHeaders } from "./compression-shared.js";
import { hostForUrl } from "./config.js";
import type { AlternatorDiscovery } from "./discovery.js";
import type { KeyRouteAffinityPlanner } from "./affinity.js";
import type { AlternatorQueryPlan } from "./query-plan.js";
import type { AlternatorNode, NormalizedAlternatorConfig } from "./types.js";
import { applyUserAgent } from "./user-agent.js";
import type { AlternatorBodyCompressor } from "./compression-types.js";

const invocationIdHeader = "x-scylladb-alternator-invocation-id";

interface AlternatorInvocationState {
  queryPlan?: AlternatorQueryPlan;
  affinityOrder?: AlternatorNode[];
  affinityReplayIndex?: number;
  readonly requests: Set<object>;
}

export interface AlternatorInvocationTracker {
  nextId: number;
  readonly statesById: Map<string, AlternatorInvocationState>;
  readonly statesByRequest: WeakMap<object, AlternatorInvocationState>;
}

export interface AlternatorMiddlewareOptions {
  discovery: AlternatorDiscovery;
  config: NormalizedAlternatorConfig;
  keyAffinity: KeyRouteAffinityPlanner;
  compressBody: AlternatorBodyCompressor;
  invocationTracker: AlternatorInvocationTracker;
}

export function createAlternatorInvocationTracker(): AlternatorInvocationTracker {
  return {
    nextId: 0,
    statesById: new Map(),
    statesByRequest: new WeakMap(),
  };
}

export function createAlternatorInvocationMiddleware<
  Input extends object,
  Output extends object,
>(tracker: AlternatorInvocationTracker): BuildMiddleware<Input, Output> {
  return (next) => async (args) => {
    if (!HttpRequest.isInstance(args.request)) {
      return next(args);
    }

    const id = `alternator-${tracker.nextId += 1}`;
    const request = HttpRequest.clone(args.request);
    request.headers = {
      ...removeHeaders(request.headers, [invocationIdHeader]),
      [invocationIdHeader]: id,
    };
    const state = createInvocationState();
    tracker.statesById.set(id, state);
    tracker.statesByRequest.set(request, state);
    state.requests.add(request);

    try {
      return await next({
        ...args,
        request,
      });
    } finally {
      tracker.statesById.delete(id);
      for (const trackedRequest of state.requests) {
        tracker.statesByRequest.delete(trackedRequest);
      }
      state.requests.clear();
    }
  };
}

export function createAlternatorRequestMiddleware<Input extends object, Output extends object>({
  discovery,
  config,
  keyAffinity,
  compressBody,
  invocationTracker,
}: AlternatorMiddlewareOptions): FinalizeRequestMiddleware<Input, Output> {
  return (next, context) => async (args) => {
    if (!HttpRequest.isInstance(args.request)) {
      return next(args);
    }

    await discovery.refreshIfDue();

    const node = nextNodeForAttempt(
      invocationState(args.request, invocationTracker),
      context,
      args.input,
      discovery,
      keyAffinity,
    );
    if (!node) {
      throw new Error("Alternator query plan exhausted");
    }

    let request = HttpRequest.clone(args.request);
    request.protocol = `${node.scheme}:`;
    request.hostname = hostForUrl(node.host);
    request.port = node.port;
    request.headers = {
      ...removeHeaders(request.headers, [invocationIdHeader]),
      host: hostHeader(node.host, node.port),
    };

    if (config.runtime === "node" && config.connection?.keepAlive !== false) {
      request.headers.connection = "keep-alive";
    }

    if (config.compression.request.enabled) {
      request = await maybeCompressRequest(request, config, compressBody);
    }

    if (config.headerOptimization.enabled) {
      // Host must be present when the signer constructs its canonical request.
      const allowedHeaders = config.noAuth
        ? config.headerOptimization.allowedHeaders
        : [...config.headerOptimization.allowedHeaders, "host"];
      request.headers = whitelistHeaders(request.headers, allowedHeaders);
    }

    return next({
      ...args,
      request,
    });
  };
}

export function createAlternatorPostSigningMiddleware<Input extends object, Output extends object>(
  config: NormalizedAlternatorConfig,
): FinalizeRequestMiddleware<Input, Output> {
  return (next) => async (args) => {
    if (!HttpRequest.isInstance(args.request)) {
      return next(args);
    }

    const request = HttpRequest.clone(args.request);
    const signedHeaders = config.headerOptimization.enabled && !config.noAuth
      ? headerValue(request.headers, "authorization")?.match(/(?:^|[\s,])SignedHeaders=([^,\s]+)/)?.[1]?.split(";") ?? []
      : [];
    const signedHeaderNames = new Set(signedHeaders.map((name) => name.toLowerCase()));
    const signedValues = Object.fromEntries(
      Object.entries(request.headers).filter(([name]) => signedHeaderNames.has(name.toLowerCase())),
    );

    if (config.compression.response.enabled) {
      request.headers = applyResponseEncodingHeaders(
        request.headers,
        config.compression.response.algorithms,
      );
    }

    if (config.headerOptimization.enabled) {
      const allowedHeaders = config.noAuth
        ? config.headerOptimization.allowedHeaders
        : [...config.headerOptimization.allowedHeaders, "authorization", ...signedHeaders];
      request.headers = whitelistHeaders(request.headers, allowedHeaders);
    }
    if (config.noAuth) {
      request.headers = removeHeaders(request.headers, [
        "authorization",
        "x-amz-content-sha256",
        "x-amz-date",
        "x-amz-security-token",
      ]);
    }

    request.headers = applyUserAgent(request.headers, config.userAgent, {
      removeAwsSdkUserAgent: config.noAuth,
    });
    if (signedHeaders.length > 0) {
      // Header normalization must retain the values used to compute the signature.
      request.headers = { ...removeHeaders(request.headers, signedHeaders), ...signedValues };
    }

    return next({
      ...args,
      request,
    });
  };
}

function nextNodeForAttempt<Input extends object>(
  state: AlternatorInvocationState,
  context: HandlerExecutionContext,
  input: Input,
  discovery: AlternatorDiscovery,
  keyAffinity: KeyRouteAffinityPlanner,
): AlternatorNode | undefined {
  if (!state.queryPlan) {
    state.queryPlan = createQueryPlan(state, context, input, discovery, keyAffinity);
  }

  const node = state.queryPlan.next();
  if (node) {
    state.affinityOrder?.push(node);
    return node;
  }

  if (state.affinityOrder?.length) {
    const index = state.affinityReplayIndex ?? 0;
    state.affinityReplayIndex = (index + 1) % state.affinityOrder.length;
    return state.affinityOrder[index];
  }

  state.queryPlan = createQueryPlan(state, context, input, discovery, keyAffinity);
  const next = state.queryPlan.next();
  if (next) {
    state.affinityOrder?.push(next);
  }
  return next;
}

function invocationState(
  request: HttpRequest,
  tracker: AlternatorInvocationTracker,
): AlternatorInvocationState {
  const requestState = tracker.statesByRequest.get(request);
  if (requestState) {
    const invocationId = headerValue(request.headers, invocationIdHeader);
    if (invocationId !== undefined) {
      tracker.statesById.set(invocationId, requestState);
    }
    requestState.requests.add(request);
    return requestState;
  }

  const invocationId = headerValue(request.headers, invocationIdHeader);
  let state = invocationId === undefined
    ? undefined
    : tracker.statesById.get(invocationId);
  state ??= createInvocationState();
  if (invocationId !== undefined) {
    tracker.statesById.set(invocationId, state);
  }
  tracker.statesByRequest.set(request, state);
  state.requests.add(request);
  return state;
}

function createInvocationState(): AlternatorInvocationState {
  return {
    requests: new Set(),
  };
}

function createQueryPlan<Input extends object>(
  state: AlternatorInvocationState,
  context: HandlerExecutionContext,
  input: Input,
  discovery: AlternatorDiscovery,
  keyAffinity: KeyRouteAffinityPlanner,
): AlternatorQueryPlan {
  const nodes = discovery.getKeyRouteAffinityNodes();
  const affinityPlan = keyAffinity.queryPlanForInput(input, nodes, context.commandName);
  if (affinityPlan) {
    state.affinityOrder = [];
    return affinityPlan;
  }
  return discovery.createQueryPlan();
}

function whitelistHeaders(
  headers: Record<string, string | undefined>,
  names: readonly string[],
): Record<string, string> {
  const allowed = new Set(names.map((name) => name.toLowerCase()));
  const nextHeaders: Record<string, string> = {};

  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || !allowed.has(name.toLowerCase())) {
      continue;
    }
    nextHeaders[name] = value;
  }

  return nextHeaders;
}

function removeHeaders(
  headers: Record<string, string | undefined>,
  names: readonly string[],
): Record<string, string> {
  const removed = new Set(names.map((name) => name.toLowerCase()));
  const nextHeaders: Record<string, string> = {};

  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || removed.has(name.toLowerCase())) {
      continue;
    }
    nextHeaders[name] = value;
  }

  return nextHeaders;
}

function headerValue(headers: Record<string, string | undefined>, name: string): string | undefined {
  const lowerName = name.toLowerCase();
  for (const [headerName, value] of Object.entries(headers)) {
    if (headerName.toLowerCase() === lowerName) {
      return value;
    }
  }
  return undefined;
}

async function maybeCompressRequest(
  request: HttpRequest,
  config: NormalizedAlternatorConfig,
  compressBody: AlternatorBodyCompressor,
): Promise<HttpRequest> {
  if (request.headers["content-encoding"] || request.headers["Content-Encoding"]) {
    return request;
  }

  const size = bodySize(request.body);
  if (size === undefined || size < config.compression.request.thresholdBytes) {
    return request;
  }

  const compressedBody = await compressBody(request.body, config.compression.request);
  if (!compressedBody) {
    return request;
  }

  const compressed = HttpRequest.clone(request);
  compressed.body = compressedBody.body;
  compressed.headers = {
    ...request.headers,
    "content-length": String(compressedBody.contentLength),
  };
  if (compressedBody.contentEncoding) {
    compressed.headers["content-encoding"] = compressedBody.contentEncoding;
  } else {
    delete compressed.headers["content-encoding"];
    delete compressed.headers["Content-Encoding"];
  }
  return compressed;
}

function bodySize(body: unknown): number | undefined {
  if (typeof body === "string") {
    return new TextEncoder().encode(body).byteLength;
  }
  if (body instanceof Uint8Array) {
    return body.byteLength;
  }
  if (body instanceof ArrayBuffer) {
    return body.byteLength;
  }
  if (ArrayBuffer.isView(body)) {
    return body.byteLength;
  }
  return undefined;
}

function hostHeader(host: string, port: number): string {
  return `${hostForUrl(host)}:${port}`;
}
