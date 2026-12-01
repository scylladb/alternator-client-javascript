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
import type { HttpHandlerOptions } from "@smithy/types";
import { bodyToString } from "./body.js";
import { hostForUrl, nodeUrl } from "./config.js";
import { routingChain, type AlternatorRoutingScope, type LocalNodesQuery } from "./routing.js";
import { AlternatorQueryPlan } from "./query-plan.js";
import type { AlternatorNode, NormalizedAlternatorConfig } from "./types.js";

interface DiscoveryRequestHandler {
  handle(request: HttpRequest, options?: HttpHandlerOptions): Promise<{ response: { statusCode: number; body?: unknown } }>;
}

type RackDatacenterSupport = "supported" | "unsupported" | "unknown";
type RackDatacenterProbeKind = "datacenter" | "rack";

interface DiscoveryDeadlineContext {
  referenced: boolean;
  readonly timers: Set<ReturnType<typeof setTimeout>>;
}

interface InFlightRefresh {
  readonly promise: Promise<AlternatorNode[]>;
  readonly deadlines: DiscoveryDeadlineContext;
}

interface InFlightAffinity {
  readonly promise: Promise<void>;
  readonly deadlines: DiscoveryDeadlineContext;
}

interface ActiveDiscoveryRequest {
  readonly abortController: AbortController;
  readonly cancellation: Promise<never>;
  readonly cancel: () => void;
  responseBody: unknown;
}

export class AlternatorDiscovery {
  private liveHosts: string[];
  private keyRouteAffinityHosts: string[] | undefined;
  private readonly affinityScopes: readonly AlternatorRoutingScope[] | undefined;
  private refreshTimer: ReturnType<typeof setInterval> | undefined;
  private lastRefreshAttempt = 0;
  private inFlightRefresh: InFlightRefresh | undefined;
  private inFlightAffinity: InFlightAffinity | undefined;
  private readonly activeDeadlines = new Set<ReturnType<typeof setTimeout>>();
  private readonly activeRequests = new Set<ActiveDiscoveryRequest>();
  private destroyed = false;

  constructor(
    private readonly config: NormalizedAlternatorConfig,
    private readonly requestHandler: DiscoveryRequestHandler,
    private readonly forwardRequestTimeoutToHandler: boolean,
  ) {
    this.liveHosts = [...config.seeds];
    const scopes = routingChain(config.routing);
    if (config.keyRouteAffinity.enabled && scopes.some((scope) => scope.kind === "rack")) {
      this.affinityScopes = convertToAffinityScopes(scopes);
    }
    if (config.runtime === "node" && config.discovery.background && config.discovery.refreshIntervalMs > 0) {
      this.refreshTimer = setInterval(() => {
        this.startRefresh(false, false).catch(() => undefined);
      }, config.discovery.refreshIntervalMs);
      this.refreshTimer.unref?.();
    }
  }

  getLiveNodes(): AlternatorNode[] {
    return this.liveHosts.map((host) => this.toNode(host));
  }

  getKeyRouteAffinityNodes(): AlternatorNode[] {
    return (this.keyRouteAffinityHosts ?? this.liveHosts).map((host) => this.toNode(host));
  }

  createQueryPlan(preferredNode?: AlternatorNode): AlternatorQueryPlan {
    return new AlternatorQueryPlan(this.getLiveNodes(), [], preferredNode);
  }

  async refreshLiveNodes(): Promise<AlternatorNode[]> {
    return this.startRefresh(true);
  }

  private async startRefresh(referenced: boolean, waitForAffinity = true): Promise<AlternatorNode[]> {
    if (!this.inFlightRefresh) {
      this.lastRefreshAttempt = Date.now();
      const deadlines: DiscoveryDeadlineContext = { referenced, timers: new Set() };
      const promise = this.refreshLiveNodesOnce(deadlines).finally(() => {
        this.inFlightRefresh = undefined;
      });
      this.inFlightRefresh = { promise, deadlines };
    }
    const refresh = this.inFlightRefresh;
    if (referenced && !this.destroyed) {
      referenceDiscoveryDeadlines(refresh.deadlines);
      if (this.inFlightAffinity) {
        referenceDiscoveryDeadlines(this.inFlightAffinity.deadlines);
      }
    }
    const nodes = await refresh.promise;
    if (waitForAffinity) {
      await this.inFlightAffinity?.promise;
      return this.getLiveNodes();
    }
    return nodes;
  }

  async refreshIfDue(): Promise<void> {
    if (this.config.runtime !== "edge") {
      return;
    }
    const interval = this.config.discovery.requestRefreshIntervalMs;
    if (interval <= 0 || Date.now() - this.lastRefreshAttempt < interval) {
      return;
    }
    await this.startRefresh(true, false);
  }

  async checkRackDatacenterSupport(): Promise<boolean> {
    const datacenterSupport = await this.probeRackDatacenterSupport("datacenter");
    const rackSupport = await this.probeRackDatacenterSupport("rack");
    return datacenterSupport === "supported" && rackSupport === "supported";
  }

  private async probeRackDatacenterSupport(
    kind: RackDatacenterProbeKind,
    deadlines?: DiscoveryDeadlineContext,
  ): Promise<RackDatacenterSupport> {
    const probe = missingScopeProbe(kind);

    for (const host of this.candidateHosts()) {
      try {
        const nodes = await this.fetchLocalNodes(host, probe, deadlines);
        return nodes.length === 0 ? "supported" : "unsupported";
      } catch {
        continue;
      }
    }
    return "unknown";
  }

  async checkIfRackAndDatacenterSetCorrectly(): Promise<void> {
    const errors: string[] = [];
    let datacenterSupport: RackDatacenterSupport | undefined;
    let rackSupport: RackDatacenterSupport | undefined;

    for (const scope of routingChain(this.config.routing)) {
      if (scope.kind === "cluster") {
        return;
      }

      datacenterSupport ??= await this.probeRackDatacenterSupport("datacenter");
      if (datacenterSupport === "unsupported") {
        throw new Error("Alternator /localnodes does not support datacenter query parameters");
      }
      if (scope.kind === "rack") {
        rackSupport ??= await this.probeRackDatacenterSupport("rack");
        if (rackSupport === "unsupported") {
          throw new Error("Alternator /localnodes does not support rack query parameters");
        }
      }

      const query = queryForRoutingScope(scope);
      try {
        const nodes = await this.fetchFirstAvailableLocalNodes(query);
        if (nodes.length > 0) {
          return;
        }
        errors.push(`scope ${routingScopeLabel(scope)} has no nodes`);
      } catch (error) {
        throw new Error(`failed to read list of nodes: ${errorMessage(error)}`);
      }
    }

    const message = errors.length > 0
      ? errors.join("; ")
      : "configured rack/datacenter routing has no matching nodes";
    throw new Error(message);
  }

  destroy(): void {
    this.destroyed = true;
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = undefined;
    }
    for (const deadline of this.activeDeadlines) {
      deadline.unref?.();
    }
    for (const request of this.activeRequests) {
      request.abortController.abort();
      destroyResponseBody(request.responseBody);
      request.cancel();
    }
  }

  private async refreshLiveNodesOnce(deadlines: DiscoveryDeadlineContext): Promise<AlternatorNode[]> {
    const candidates = this.candidateHosts();
    let datacenterSupport: RackDatacenterSupport | undefined;
    let rackSupport: RackDatacenterSupport | undefined;
    const results = new Map<string, string[]>();

    const nodes = await this.resolveScopes(
      routingChain(this.config.routing),
      async (scope) => {
        if (scope.kind !== "cluster") {
          datacenterSupport ??= await this.probeRackDatacenterSupport("datacenter", deadlines);
          if (datacenterSupport === "unsupported") {
            this.config.logger.debug?.("alternator discovery: datacenter query parameters are unsupported", {
              scope: routingScopeLabel(scope),
            });
            return [];
          }
          if (scope.kind === "rack") {
            rackSupport ??= await this.probeRackDatacenterSupport("rack", deadlines);
            if (rackSupport === "unsupported") {
              this.config.logger.debug?.("alternator discovery: rack query parameters are unsupported", {
                scope: routingScopeLabel(scope),
              });
              return [];
            }
          }
        }
        const nodes = await this.fetchNodesForScope(scope, deadlines, candidates);
        if (this.affinityScopes) {
          results.set(discoveryOperationKey(scope), nodes);
        }
        return nodes;
      },
      "alternator discovery: localnodes request failed",
    );
    if (nodes) {
      this.liveHosts = normalizeDiscoveredHosts(nodes);
      this.refreshKeyRouteAffinityHosts(deadlines, datacenterSupport, results);
    }

    return this.getLiveNodes();
  }

  private refreshKeyRouteAffinityHosts(
    deadlines: DiscoveryDeadlineContext,
    datacenterSupport: RackDatacenterSupport | undefined,
    results: ReadonlyMap<string, string[]>,
  ): void {
    if (this.inFlightAffinity) {
      if (deadlines.referenced && !this.destroyed) {
        referenceDiscoveryDeadlines(this.inFlightAffinity.deadlines);
      }
      return;
    }
    const promise = this.refreshKeyRouteAffinityHostsOnce(deadlines, datacenterSupport, results).finally(() => {
      this.inFlightAffinity = undefined;
    });
    this.inFlightAffinity = { promise, deadlines };
    void promise.catch(() => undefined);
  }

  private async refreshKeyRouteAffinityHostsOnce(
    deadlines: DiscoveryDeadlineContext,
    datacenterSupport: RackDatacenterSupport | undefined,
    results: ReadonlyMap<string, string[]>,
  ): Promise<void> {
    const nodes = await this.resolveScopes(
      this.affinityScopes ?? [],
      async (scope) => {
        if (scope.kind === "datacenter" && datacenterSupport === "unsupported") {
          return [];
        }
        // Inspect the chain in order even when a later fallback is already cached.
        const operation = discoveryOperationKey(scope);
        const nodes = results.get(operation) ?? await this.fetchNodesForScope(scope, deadlines);
        return normalizeDiscoveredHosts(nodes);
      },
      "alternator discovery: affinity localnodes request failed",
    );
    if (nodes) {
      this.keyRouteAffinityHosts = nodes;
    }
  }

  private async resolveScopes(
    scopes: readonly AlternatorRoutingScope[],
    fetchNodes: (scope: AlternatorRoutingScope) => Promise<string[]>,
    failureMessage: string,
  ): Promise<string[] | undefined> {
    for (const scope of scopes) {
      try {
        const nodes = await fetchNodes(scope);
        if (nodes.length > 0) {
          return nodes;
        }
      } catch (error) {
        this.config.logger.debug?.(failureMessage, {
          scope: routingScopeLabel(scope),
          error,
        });
      }
    }
  }

  private async fetchNodesForScope(
    scope: AlternatorRoutingScope,
    deadlines: DiscoveryDeadlineContext,
    candidates?: readonly string[],
  ): Promise<string[]> {
    return scope.kind === "cluster"
      ? this.fetchClusterLocalNodes(deadlines)
      : this.fetchFirstAvailableLocalNodes(queryForRoutingScope(scope), candidates, deadlines);
  }

  private candidateHosts(): string[] {
    return [...new Set([...this.liveHosts, ...this.config.seeds])];
  }

  private async fetchClusterLocalNodes(deadlines: DiscoveryDeadlineContext): Promise<string[]> {
    const nodes: string[] = [];
    const query: LocalNodesQuery = {};

    for (const host of this.config.seeds) {
      try {
        const discovered = await this.fetchLocalNodes(host, query, deadlines);
        if (discovered.length > 0) {
          nodes.push(...discovered);
        } else {
          this.config.logger.debug?.("alternator discovery: localnodes returned no nodes", { host, query });
        }
      } catch (error) {
        this.config.logger.debug?.("alternator discovery: localnodes request failed", {
          host,
          query,
          error,
        });
      }
    }

    return normalizeDiscoveredHosts(nodes);
  }

  private async fetchFirstAvailableLocalNodes(
    query: LocalNodesQuery,
    candidates: readonly string[] = this.candidateHosts(),
    deadlines?: DiscoveryDeadlineContext,
  ): Promise<string[]> {
    let lastError: unknown;
    let sawEmptyResponse = false;
    for (const host of candidates) {
      try {
        const nodes = await this.fetchLocalNodes(host, query, deadlines);
        if (nodes.length > 0) {
          return nodes;
        }
        sawEmptyResponse = true;
        this.config.logger.debug?.("alternator discovery: localnodes returned no nodes", { host, query });
      } catch (error) {
        lastError = error;
        this.config.logger.debug?.("alternator discovery: localnodes request failed", {
          host,
          query,
          error,
        });
      }
    }
    if (sawEmptyResponse) {
      return [];
    }
    if (lastError instanceof Error) {
      throw lastError;
    }
    throw new Error(lastError === undefined ? "no Alternator seed hosts are available" : errorMessage(lastError));
  }

  private async fetchLocalNodes(
    host: string,
    query: LocalNodesQuery,
    deadlines?: DiscoveryDeadlineContext,
  ): Promise<string[]> {
    if (this.destroyed) {
      throw new Error("Alternator discovery has been destroyed");
    }

    const request = new HttpRequest({
      protocol: `${this.config.scheme}:`,
      method: "GET",
      hostname: hostForUrl(host),
      port: this.config.port,
      path: "/localnodes",
      query: queryToRequestQuery(query),
      headers: {
        host: hostHeader(host, this.config.port),
      },
    });
    const timeoutMs = this.config.discovery.timeoutMs;
    const abortController = new AbortController();
    let rejectCancellation!: (error: Error) => void;
    const cancellation = new Promise<never>((_resolve, reject) => {
      rejectCancellation = reject;
    });
    const activeRequest: ActiveDiscoveryRequest = {
      abortController,
      cancellation,
      cancel: () => rejectCancellation(new Error("Alternator discovery has been destroyed")),
      responseBody: undefined,
    };
    this.activeRequests.add(activeRequest);
    let responseBody: unknown;
    const fetchNodes = async (): Promise<string[]> => {
      const response = await this.requestHandler.handle(request, {
        // Built-in handlers use the deadline below so it can be released during
        // destroy. Custom handlers also receive it for transport-level cleanup.
        requestTimeout: this.forwardRequestTimeoutToHandler ? timeoutMs : 0,
        abortSignal: abortController.signal,
      });
      responseBody = response.response.body;
      activeRequest.responseBody = responseBody;
      if (this.destroyed) {
        destroyResponseBody(responseBody);
        throw new Error("Alternator discovery has been destroyed");
      }

      if (response.response.statusCode < 200 || response.response.statusCode >= 300) {
        await drainResponseBody(responseBody, timeoutMs);
        throw new Error(`/localnodes returned HTTP ${response.response.statusCode}`);
      }

      const body = await bodyToString(responseBody);
      const parsed: unknown = JSON.parse(body);
      if (!Array.isArray(parsed) || !parsed.every((node) => typeof node === "string")) {
        throw new Error("/localnodes returned an invalid node list");
      }
      return parsed;
    };

    if (timeoutMs <= 0) {
      try {
        return await Promise.race([fetchNodes(), cancellation]);
      } finally {
        this.activeRequests.delete(activeRequest);
      }
    }

    let timeout: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timeout = setTimeout(() => {
        abortController.abort();
        destroyResponseBody(responseBody);
        reject(new Error(`/localnodes request timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      this.activeDeadlines.add(timeout);
      deadlines?.timers.add(timeout);
      if (this.destroyed || (deadlines && !deadlines.referenced)) {
        timeout.unref?.();
      }
    });

    try {
      return await Promise.race([fetchNodes(), timeoutPromise, cancellation]);
    } finally {
      this.activeRequests.delete(activeRequest);
      if (timeout) {
        this.activeDeadlines.delete(timeout);
        deadlines?.timers.delete(timeout);
        clearTimeout(timeout);
      }
    }
  }

  private toNode(host: string): AlternatorNode {
    return {
      host,
      scheme: this.config.scheme,
      port: this.config.port,
      url: nodeUrl(host, this.config),
    };
  }
}

function referenceDiscoveryDeadlines(deadlines: DiscoveryDeadlineContext): void {
  if (deadlines.referenced) {
    return;
  }
  deadlines.referenced = true;
  for (const timer of deadlines.timers) {
    timer.ref?.();
  }
}

async function drainResponseBody(body: unknown, timeoutMs: number): Promise<void> {
  const drain = bodyToString(body).then(
    () => undefined,
    () => undefined,
  );
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<void>((resolve) => {
    timeout = setTimeout(() => {
      destroyResponseBody(body);
      resolve();
    }, Math.max(1, timeoutMs));
    timeout.unref?.();
  });

  await Promise.race([drain, timeoutPromise]);
  if (timeout) {
    clearTimeout(timeout);
  }
}

function destroyResponseBody(body: unknown): void {
  if (typeof body !== "object" || body === null) {
    return;
  }

  if ("destroy" in body && typeof (body as { destroy?: unknown }).destroy === "function") {
    try {
      (body as { destroy(): void }).destroy();
    } catch (_error) {
      return;
    }
    return;
  }

  if ("cancel" in body && typeof (body as { cancel?: unknown }).cancel === "function") {
    try {
      const cancellation = (body as { cancel(): unknown }).cancel();
      void Promise.resolve(cancellation).catch(() => undefined);
    } catch (_error) {
      return;
    }
  }
}

function queryToRequestQuery(query: LocalNodesQuery): Record<string, string> {
  const result: Record<string, string> = {};
  if (query.dc) {
    result.dc = query.dc;
  }
  if (query.rack) {
    result.rack = query.rack;
  }
  return result;
}

function missingScopeProbe(kind: RackDatacenterProbeKind): LocalNodesQuery {
  switch (kind) {
    case "datacenter":
      return { dc: "__alternator_client_missing_dc__" };
    case "rack":
      return { rack: "__alternator_client_missing_rack__" };
  }
}

function normalizeDiscoveredHosts(hosts: readonly string[]): string[] {
  return [...new Set(hosts.map((host) => host.trim()).filter(Boolean))];
}

function hostHeader(host: string, port: number): string {
  return `${hostForUrl(host)}:${port}`;
}

function queryForRoutingScope(scope: AlternatorRoutingScope): LocalNodesQuery {
  switch (scope.kind) {
    case "cluster":
      return {};
    case "datacenter":
      return { dc: scope.datacenter };
    case "rack":
      return { dc: scope.datacenter, rack: scope.rack };
  }
}

function discoveryOperationKey(scope: AlternatorRoutingScope): string {
  return JSON.stringify([scope.kind === "cluster", queryForRoutingScope(scope)]);
}

function convertToAffinityScopes(scopes: readonly AlternatorRoutingScope[]): AlternatorRoutingScope[] {
  const operations = new Set<string>();
  return scopes.map<AlternatorRoutingScope>((scope) => scope.kind === "rack"
    ? { kind: "datacenter", datacenter: scope.datacenter }
    : scope).filter((scope) => {
    const operation = discoveryOperationKey(scope);
    if (operations.has(operation)) {
      return false;
    }
    operations.add(operation);
    return true;
  });
}

function routingScopeLabel(scope: AlternatorRoutingScope): string {
  switch (scope.kind) {
    case "cluster":
      return "Cluster()";
    case "datacenter":
      return `Datacenter(dc=${scope.datacenter})`;
    case "rack":
      return `Rack(dc=${scope.datacenter}, rack=${scope.rack})`;
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === "object" && error !== null) {
    return JSON.stringify(error) ?? Object.prototype.toString.call(error);
  }
  switch (typeof error) {
    case "bigint":
    case "number":
      return error.toString();
    case "boolean":
      return error ? "true" : "false";
    case "function":
      return error.name ? `[function ${error.name}]` : "[function]";
    case "symbol":
      return error.description ?? error.toString();
    case "string":
      return error;
    case "undefined":
      return "undefined";
  }
  return "unknown";
}
