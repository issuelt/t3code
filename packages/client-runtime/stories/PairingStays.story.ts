import { describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { HostRef } from "../testkit/story/Runner.ts";
import * as Story from "../testkit/story/Story.ts";

const { Auth, Connection } = Story;

const LAN = "http://192.168.1.60:3773";
const TAILNET = "http://100.101.102.60:3773";
const SECOND_TAILNET = "http://100.101.102.61:3773";

const defineBox = (id: string) =>
  Story.Host.define(id, {
    label: "Studio Mac",
    httpBaseUrl: LAN,
    aliasOrigins: [TAILNET, SECOND_TAILNET],
    dpopEnabled: true,
  });

type Refusal = "session_expired" | "session_revoked";

/** The host refuses these tokens for their reason, and takes any other. */
const refuseTokens = (box: HostRef, refusals: Readonly<Record<string, Refusal>>) =>
  Story.Host.configure(box, `refuse ${Object.keys(refusals).join(", ")}`, (host) =>
    host.setHttpHandler("/api/auth/websocket-ticket/rpc", ({ headers }) =>
      Effect.sync(() => {
        const presented = headers.get("authorization")?.split(" ")[1] ?? "";
        const credentialFailureReason = refusals[presented];
        return credentialFailureReason !== undefined
          ? Response.json(
              {
                _tag: "EnvironmentAuthInvalidError",
                code: "auth_invalid",
                reason: "invalid_credential",
                credentialFailureReason,
                traceId: "trace-old-sign-in",
              },
              { status: 401 },
            )
          : Response.json({
              ticket: "ws-ticket-accepted",
              expiresAt: DateTime.formatIso(DateTime.makeUnsafe(4_000_000_000_000)),
            });
      }),
    ),
  );

/** Wi-Fi paired long ago with a token that cannot renew, then the same machine over Tailscale. */
const pairedTwice = (box: HostRef) => [
  Story.Client.registerBearer(box, { httpBaseUrl: LAN, bearerToken: "old-wifi-token" }),
  Story.Client.awaitConnected(box, { minGeneration: 1 }),
  Story.Client.pair(box, {
    host: TAILNET,
    pairingCode: "tailnet-code",
    expectedEnvironmentId: box.environmentId,
  }),
  Story.Client.awaitConnected(box),
];

const tailscaleOff = (box: HostRef) =>
  Connection.setEndpoint(box, { origin: TAILNET, httpSilent: true, socketSilent: true });
const awayFromHome = (box: HostRef) =>
  Connection.setEndpoint(box, { origin: LAN, httpSilent: true, socketSilent: true });
const reachable = (box: HostRef, origin: string) =>
  Connection.setEndpoint(box, { origin, httpSilent: false, socketSilent: false });
const lanId = (box: HostRef) => `bearer:${box.environmentId}:${LAN}`;

describe("Spec: a paired machine stays paired", () => {
  it.effect(
    "an ended Wi-Fi pairing is replaced by the Tailscale one, also with Tailscale off",
    () => {
      const box = defineBox("env-two-pairings");
      return Story.make({ name: "ended-pairing-heals", hosts: [box] })(
        ...pairedTwice(box),
        refuseTokens(box, { "old-wifi-token": "session_expired" }),
        tailscaleOff(box),
        Story.Client.restart(),
        Connection.stepUntil(box, { step: "500 millis", maxSteps: 40, connected: true }),
        Connection.expectState(box, { phase: "connected", prepared: { httpBaseUrlContains: LAN } }),
        // Nothing is copied, so a new pairing for this address is never overwritten.
        Connection.expectStorage(box, {
          bearerCredential: { connectionId: lanId(box), token: "old-wifi-token" },
        }),
      );
    },
  );

  it.effect("goes on to an older pairing when the newest one was revoked", () => {
    const box = defineBox("env-newest-revoked");
    return Story.make({ name: "older-pairing-still-works", hosts: [box] })(
      ...pairedTwice(box),
      Story.Client.registerBearer(box, { httpBaseUrl: SECOND_TAILNET }),
      Story.Client.awaitConnected(box),
      Auth.seedDirectDpop(box, {
        connectionId: `bearer:${box.environmentId}:${SECOND_TAILNET}`,
        accessToken: "newest",
        expiresInMs: 7_200_000,
      }),
      refuseTokens(box, { "old-wifi-token": "session_expired", newest: "session_revoked" }),
      tailscaleOff(box),
      Connection.setEndpoint(box, { origin: SECOND_TAILNET, httpSilent: true, socketSilent: true }),
      Story.Client.restart(),
      Connection.stepUntil(box, { step: "500 millis", maxSteps: 40, connected: true }),
      Connection.expectState(box, { phase: "connected", prepared: { httpBaseUrlContains: LAN } }),
    );
  });

  it.effect("a better-route check heals the Wi-Fi pairing while Tailscale is still on", () => {
    const box = defineBox("env-heals-early");
    return Story.make({ name: "ended-pairing-heals-early", hosts: [box] })(
      ...pairedTwice(box),
      awayFromHome(box),
      Story.Client.restart(),
      Connection.stepUntil(box, { step: "500 millis", maxSteps: 40, connected: true }),
      Connection.expectState(box, { prepared: { httpBaseUrlContains: TAILNET } }),
      refuseTokens(box, { "old-wifi-token": "session_expired" }),
      reachable(box, LAN),
      Story.Network.wakeup("network-changed"),
      Connection.stepUntil(box, { step: "1 second", maxSteps: 90, preparedUrlIncludes: LAN }),
      Connection.expectState(box, {
        phase: "connected",
        hasRefusedRoutes: false,
        prepared: { httpBaseUrlContains: LAN },
      }),
    );
  });

  it.effect("a pairing that cannot move still reconnects once its own address answers", () => {
    const box = defineBox("env-tokens-stay");
    return Story.make({ name: "bearer-tokens-stay-put", hosts: [box] })(
      Story.Client.registerBearer(box, { httpBaseUrl: LAN, bearerToken: "wifi-token" }),
      Story.Client.awaitConnected(box, { minGeneration: 1 }),
      Story.Client.registerBearer(box, { httpBaseUrl: TAILNET, bearerToken: "tailnet-token" }),
      Story.Client.awaitConnected(box),
      refuseTokens(box, { "wifi-token": "session_expired" }),
      tailscaleOff(box),
      Story.Client.restart(),
      Connection.stepUntil(box, { step: "500 millis", maxSteps: 60, phase: "blocked" }),
      Connection.expectStorage(box, {
        bearerCredential: { connectionId: lanId(box), token: "wifi-token" },
      }),
      Connection.expectEntry(box, { present: true, enabled: true }),
      reachable(box, TAILNET),
      Connection.stepUntil(box, { step: "1 second", maxSteps: 330, connected: true }),
      Connection.expectState(box, { prepared: { httpBaseUrlContains: TAILNET } }),
    );
  });

  it.effect("a pairing the host revoked is not replaced", () => {
    const box = defineBox("env-revoked");
    return Story.make({ name: "revoked-pairing-stays-revoked", hosts: [box] })(
      ...pairedTwice(box),
      refuseTokens(box, { "old-wifi-token": "session_revoked" }),
      tailscaleOff(box),
      Story.Client.restart(),
      Connection.stepUntil(box, { step: "500 millis", maxSteps: 60, phase: "blocked" }),
      Connection.expectState(box, {
        phase: "blocked",
        failure: { failureCause: "session_revoked" },
      }),
      Connection.expectStorage(box, {
        bearerCredential: { connectionId: lanId(box), token: "old-wifi-token" },
      }),
    );
  });

  it.effect("stays listed for weeks away from every address, then reconnects by itself", () => {
    const box = defineBox("env-away");
    return Story.make({ name: "away-for-weeks", hosts: [box] })(
      ...pairedTwice(box),
      awayFromHome(box),
      tailscaleOff(box),
      Story.Client.restart(),
      Connection.stepUntil(box, { step: "6 hours", maxSteps: 80 }),
      Connection.expectEntry(box, { present: true, enabled: true, alternateRouteCount: 1 }),
      Connection.expectState(box, { failure: { tag: "ConnectionTransientError" } }),
      reachable(box, TAILNET),
      Connection.stepUntil(box, { step: "1 minute", maxSteps: 30, connected: true }),
      Story.Client.expectConnected(box),
    );
  });

  it.effect("reconnects by itself after the host's clock is set", () => {
    const box = defineBox("env-clock");
    return Story.make({ name: "clock-corrected", hosts: [box] })(
      Story.Client.pair(box, { host: LAN, pairingCode: "lan-code" }),
      Story.Client.awaitConnected(box, { minGeneration: 1 }),
      Auth.setHostFault(box, { wsTicket: { status: 401, dpopFailureReason: "time_window" } }),
      Story.Client.restart(),
      Connection.stepUntil(box, { step: "500 millis", maxSteps: 40, phase: "blocked" }),
      Connection.expectState(box, { phase: "blocked", failure: { failureCause: "clock_skew" } }),
      Auth.setHostFault(box, { wsTicket: null }),
      Connection.stepUntil(box, { step: "1 second", maxSteps: 330, connected: true }),
      Story.Client.expectConnected(box),
    );
  });

  it.effect("reconnects by itself when another machine gives the address back", () => {
    const box = defineBox("env-address-taken");
    return Story.make({ name: "address-taken-and-returned", hosts: [box] })(
      Story.Client.pair(box, { host: LAN, pairingCode: "lan-code" }),
      Story.Client.awaitConnected(box, { minGeneration: 1 }),
      Auth.setIdentity(box, "env-someone-else", { origin: LAN }),
      Story.Client.restart(),
      Connection.stepUntil(box, { step: "500 millis", maxSteps: 40, phase: "blocked" }),
      Connection.expectEntry(box, { present: true, enabled: true }),
      Auth.setIdentity(box, null, { origin: LAN }),
      Connection.stepUntil(box, { step: "1 second", maxSteps: 330, connected: true }),
      Story.Client.expectConnected(box),
    );
  });
});
