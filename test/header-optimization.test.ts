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

import { DynamoDBClient, ListTablesCommand, type ServiceInputTypes, type ServiceOutputTypes } from "@aws-sdk/client-dynamodb";
import { HttpRequest } from "@smithy/protocol-http";
import type { FinalizeRequestMiddleware } from "@smithy/types";
import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AlternatorDynamoDBClient } from "../src/index.js";
import { AlternatorDynamoDBClient as EdgeClient } from "../src/edge.js";
import { commandRequests, jsonResponse, RecordingHandler } from "./helpers.js";

const credentials = { accessKeyId: "key", secretAccessKey: "secret" };
const authenticationHeaders = [
  "Authorization", "X-Amz-Date", "X-Amz-Security-Token", "X-Amz-Content-Sha256",
];

describe.each([
  ["node", AlternatorDynamoDBClient], ["edge", EdgeClient],
] as const)("%s header optimization", (runtime, Client) => {
  it.each([
    true as const,
    { allowedHeaders: ["Host", "X-Amz-Target", "Authorization"] },
    { allowedHeaders: ["x-aMz-TaRgEt"] },
    { allowedHeaders: [], additionalAllowedHeaders: ["X-Amz-Target", "Content-Type"] },
  ])("preserves a valid signature with allowlist %j", async (headerOptimization) => {
    const handler = new RecordingHandler(() => ({ TableNames: [] }));
    const client = new Client({
      seeds: ["seed"], runtime, requestHandler: handler,
      discovery: { background: false }, credentials, headerOptimization,
    });

    try {
      await client.send(new ListTablesCommand({}));
      const [request] = commandRequests(handler);
      expect(request).toBeDefined();
      expectValidSignature(request!);
      expect(request!.headers.host).toBe("seed:8080");
      expect(request!.headers["amz-sdk-invocation-id"]).toBeUndefined();
      expect(request!.headers["amz-sdk-request"]).toBeUndefined();
    } finally {
      client.destroy();
    }
  });

  it.each([
    false as const,
    { allowedHeaders: ["Host", "X-Amz-Target", ...authenticationHeaders] },
    { additionalAllowedHeaders: authenticationHeaders.map((name) => name.toUpperCase()) },
  ])("removes synthetic authentication with allowlist %j", async (headerOptimization) => {
    const handler = new RecordingHandler(() => ({ TableNames: [] }));
    const client = new Client({
      seeds: ["seed"], runtime, requestHandler: handler,
      discovery: { background: false }, headerOptimization,
    });

    try {
      await client.send(new ListTablesCommand({}));
      const headers = commandRequests(handler)[0]!.headers;
      for (const name of authenticationHeaders) {
        expect(Object.keys(headers).map((key) => key.toLowerCase())).not.toContain(name.toLowerCase());
      }
    } finally {
      client.destroy();
    }
  });

  it.each([false as const, { value: "configured-agent/1" }])("preserves signed values with user agent %j", async (userAgent) => {
    const handler = new RecordingHandler(() => ({ TableNames: [] }));
    const signingClient = new DynamoDBClient({ region: "us-east-1", credentials });
    const client = new Client({
      seeds: ["seed"], runtime, requestHandler: handler,
      discovery: { background: false }, credentials, userAgent,
      headerOptimization: { allowedHeaders: ["X-Amz-Target"] },
      compression: { response: { algorithms: ["gzip"] } },
      signer: async () => {
        const signer = await signingClient.config.signer();
        return {
          sign: (request, options) => signer.sign({
            ...request,
            headers: {
              ...request.headers,
              "User-Agent": "signed-agent/1",
              "Accept-Encoding": "identity",
            },
          }, { ...options, signableHeaders: new Set(["user-agent", "accept-encoding"]) }),
        };
      },
    });

    try {
      await client.send(new ListTablesCommand({}));
      const [request] = commandRequests(handler);
      expect(request).toBeDefined();
      expectValidSignature(request!);
      expect(request!.headers["User-Agent"]).toBe("signed-agent/1");
      expect(request!.headers["Accept-Encoding"]).toBe("identity");
      for (const name of ["user-agent", "accept-encoding"]) {
        expect(Object.keys(request!.headers).filter((key) => key.toLowerCase() === name)).toHaveLength(1);
      }
    } finally {
      client.destroy();
      signingClient.destroy();
    }
  });

  it.each([false, true])("preserves signed headers on retries (reordered Authorization: %s)", async (reorderAuthorization) => {
    let attempts = 0;
    let signingAttempts = 0;
    const handler = new RecordingHandler((request) => {
      if (request.path === "/localnodes") {
        return [];
      }
      attempts += 1;
      return attempts === 1
        ? jsonResponse({ __type: "InternalServerError", message: "retry" }, 500)
        : { TableNames: [] };
    });
    const client = new Client({
      seeds: ["seed"], runtime, requestHandler: handler,
      discovery: { background: false }, credentials,
      headerOptimization: { allowedHeaders: ["X-Amz-Target"] },
      maxAttempts: 2,
    });
    const addSignedHeader: FinalizeRequestMiddleware<ServiceInputTypes, ServiceOutputTypes> =
      (next) => (args) => {
        if (HttpRequest.isInstance(args.request)) {
          args.request.headers["X-Custom-Signed"] = `signed value ${++signingAttempts}`;
        }
        return next(args);
      };
    client.middlewareStack.addRelativeTo(
      addSignedHeader,
      { relation: "after", toMiddleware: "alternatorRequestMiddleware", name: "addSignedHeader" },
    );
    const capitalizeAuthorization: FinalizeRequestMiddleware<ServiceInputTypes, ServiceOutputTypes> =
      (next) => (args) => {
        if (HttpRequest.isInstance(args.request)) {
          args.request.headers.Authorization = args.request.headers.authorization!;
          if (reorderAuthorization) {
            const [credential, signedHeaders, signature] = args.request.headers.Authorization
              .slice("AWS4-HMAC-SHA256 ".length).split(", ");
            args.request.headers.Authorization = `AWS4-HMAC-SHA256 ${signedHeaders}, ${credential}, ${signature}`;
          }
          delete args.request.headers.authorization;
          args.request.headers["X-Unsigned-Bookkeeping"] = "remove me";
        }
        return next(args);
      };
    client.middlewareStack.addRelativeTo(
      capitalizeAuthorization,
      { relation: "before", toMiddleware: "alternatorPostSigningMiddleware", name: "capitalizeAuthorization" },
    );

    try {
      await client.send(new ListTablesCommand({}));
      const requests = commandRequests(handler);
      expect(requests).toHaveLength(2);
      for (const [index, request] of requests.entries()) {
        expectValidSignature(request);
        expect(request.headers["X-Custom-Signed"]).toBe(`signed value ${index + 1}`);
        expect(request.headers["X-Unsigned-Bookkeeping"]).toBeUndefined();
      }
      expect(requests[0]!.headers.Authorization).not.toBe(requests[1]!.headers.Authorization);
    } finally {
      client.destroy();
    }
  });
});

// Recompute SigV4 from the final wire request, independently of the SDK signer.
function expectValidSignature(request: HttpRequest): void {
  const headers = Object.fromEntries(
    Object.entries(request.headers).map(([name, value]) => [name.toLowerCase(), value]),
  );
  const authorization = headers.authorization ?? "";
  const scope = authorization.match(/Credential=key\/([^,\s]+)/)?.[1];
  const signedHeaders = authorization.match(/SignedHeaders=([^,\s]+)/)?.[1];
  expect(scope).toBeDefined();
  expect(signedHeaders).toBeDefined();
  const canonicalHeaders = signedHeaders!.split(";").map((name) => {
    expect(headers[name], `missing signed header: ${name}`).toBeDefined();
    return `${name}:${headers[name]!.trim().replace(/\s+/g, " ")}\n`;
  }).join("");
  const body = typeof request.body === "string" ? request.body : request.body as Uint8Array;
  const payloadHash = createHash("sha256").update(body).digest("hex");
  const canonicalRequest = [
    request.method, request.path, "", canonicalHeaders, signedHeaders, payloadHash,
  ].join("\n");
  const stringToSign = [
    "AWS4-HMAC-SHA256", headers["x-amz-date"], scope,
    createHash("sha256").update(canonicalRequest).digest("hex"),
  ].join("\n");
  let signingKey: string | Buffer = `AWS4${credentials.secretAccessKey}`;
  for (const part of scope!.split("/")) {
    signingKey = createHmac("sha256", signingKey).update(part).digest();
  }
  const signature = createHmac("sha256", signingKey).update(stringToSign).digest("hex");
  expect(authorization.match(/Signature=([a-f0-9]+)/)?.[1]).toBe(signature);
}
