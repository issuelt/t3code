import { describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import type * as Duration from "effect/Duration";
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

const authInvalid = (
  reason:
    | { readonly credentialFailureReason: Refusal }
    | { readonly dpopFailureReason: "request_mismatch" },
) =>
  Response.json(
    {
      _tag: "EnvironmentAuthInvalidError",
      code: "auth_invalid",
      reason: "invalid_credential",
      traceId: "trace-old-sign-in",
      ...reason,
    },
    { status: 401 },
  );
const ticketAccepted = () =>
  Response.json({
    ticket: "ws-ticket-accepted",
    expiresAt: DateTime.formatIso(DateTime.makeUnsafe(4_000_000_000_000)),
  });

/** The host refuses these tokens for their reason, and takes any other. */
const refuseTokens = (
  box: HostRef,
  refusals: Readonly<Record<string, Refusal>>,
  delay: Duration.Input = 0,
) =>
  Story.Host.configure(box, `refuse ${Object.keys(refusals).join(", ")}`, (host) =>
    host.setHttpHandler("/api/auth/websocket-ticket/rpc", ({ headers }) =>
      Effect.gen(function* () {
        const presented = headers.get("authorization")?.split(" ")[1] ?? "";
        const credentialFailureReason = refusals[presented];
        if (credentialFailureReason !== undefined) yield* Effect.sleep(delay);
        return credentialFailureReason === undefined
          ? ticketAccepted()
          : authInvalid({ credentialFailureReason });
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

  it.effect(
    "goes on to an older pairing when the newest one was revoked, also after slow refusals",
    () => {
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
        refuseTokens(
          box,
          { "old-wifi-token": "session_expired", newest: "session_revoked" },
          "6 seconds",
        ),
        tailscaleOff(box),
        Connection.setEndpoint(box, {
          origin: SECOND_TAILNET,
          httpSilent: true,
          socketSilent: true,
        }),
        Story.Client.restart(),
        Connection.stepUntil(box, { step: "500 millis", maxSteps: 40, connected: true }),
        Connection.expectState(box, { phase: "connected", prepared: { httpBaseUrlContains: LAN } }),
      );
    },
  );

  it.effect("a proxy that breaks one address does not rule the pairing out on another", () => {
    const box = defineBox("env-behind-proxy");
    return Story.make({ name: "address-refusal-is-not-the-pairing", hosts: [box] })(
      Story.Client.registerBearer(box, { httpBaseUrl: LAN, bearerToken: "ended-1" }),
      Story.Client.registerBearer(box, { httpBaseUrl: TAILNET, bearerToken: "ended-2" }),
      Story.Client.pair(box, {
        host: SECOND_TAILNET,
        pairingCode: "second-code",
        expectedEnvironmentId: box.environmentId,
      }),
      Story.Client.awaitConnected(box),
      Story.Host.configure(box, "end both bearers, and break proofs on the LAN address", (host) =>
        host.setHttpHandler("/api/auth/websocket-ticket/rpc", ({ url, headers }) =>
          Effect.sync(() => {
            const ended = headers.get("authorization")?.includes("ended-") === true;
            return ended || url.origin === LAN
              ? authInvalid(
                  ended
                    ? { credentialFailureReason: "session_expired" }
                    : { dpopFailureReason: "request_mismatch" },
                )
              : ticketAccepted();
          }),
        ),
      ),
      Connection.setEndpoint(box, { origin: SECOND_TAILNET, httpSilent: true, socketSilent: true }),
      Story.Client.restart(),
      Connection.stepUntil(box, { step: "500 millis", maxSteps: 60, connected: true }),
      Connection.expectState(box, {
        phase: "connected",
        prepared: { httpBaseUrlContains: TAILNET },
      }),
    );
  });

  it.effect.each([
    { name: "renewals", tokenLeftMs: -1_000, refusalDelay: "9800 millis" as const },
    { name: "tickets and renewals", tokenLeftMs: 7_200_000, refusalDelay: "6500 millis" as const },
  ])("slowly refused $name of every pairing still leave time for T3 Connect", (testCase) => {
    const tunnel = "https://tunnel-slow.example.test";
    const box = Story.Host.define("env-slow-refusals", {
      label: "Studio Mac",
      httpBaseUrl: LAN,
      aliasOrigins: [TAILNET, SECOND_TAILNET, tunnel],
      dpopEnabled: true,
    });
    const ended = [LAN, TAILNET, SECOND_TAILNET];
    const refuseSlowly = Effect.map(Effect.sleep(testCase.refusalDelay), () =>
      authInvalid({ credentialFailureReason: "session_expired" }),
    );
    return Story.make({
      name: "slow-refusals-leave-time-for-relay",
      initialCloudAccount: { accountId: "account-1" },
      hosts: [box],
    })(
      Story.Relay.linkHost(box, { httpBaseUrl: tunnel }),
      ...ended.map((httpBaseUrl) => Story.Client.registerBearer(box, { httpBaseUrl })),
      Story.Client.registerRelay(box),
      Story.Client.awaitConnected(box),
      ...ended.map((origin) =>
        Auth.seedDirectDpop(box, {
          connectionId: `bearer:${box.environmentId}:${origin}`,
          accessToken: `ended ${origin}`,
          expiresInMs: testCase.tokenLeftMs,
        }),
      ),
      Story.Host.configure(box, "refuse every direct sign-in slowly", (host) => {
        host.setHttpHandler("/api/auth/websocket-ticket/rpc", ({ url }) =>
          url.origin === tunnel ? Effect.sync(ticketAccepted) : refuseSlowly,
        );
        host.setHttpHandler("/oauth/token", ({ url }) =>
          url.origin === tunnel
            ? Effect.sync(() =>
                Response.json({
                  access_token: "relay-token",
                  issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
                  token_type: "DPoP",
                  expires_in: 3_600,
                  scope: "orchestration:read",
                }),
              )
            : refuseSlowly,
        );
      }),
      Story.Client.restart(),
      Connection.stepUntil(box, { step: "200 millis", maxSteps: 290, connected: true }),
      Connection.expectState(box, {
        phase: "connected",
        generation: 1,
        prepared: { targetTag: "RelayConnectionTarget" },
      }),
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
