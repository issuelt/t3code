import {
  createEnvironmentRpcCommand,
  createGuardedEnvironmentRpcQuery,
} from "@t3tools/client-runtime/state/runtime";
import { connectionAtomRuntime } from "../connection/runtime";

export const captainList = createGuardedEnvironmentRpcQuery(connectionAtomRuntime, {
  label: "captains:list",
  tag: "captain.list",
  idleTtlMs: 0,
});

export const captainActivity = createGuardedEnvironmentRpcQuery(connectionAtomRuntime, {
  label: "captains:activity",
  tag: "captain.activity",
  idleTtlMs: 0,
});

export const setCaptain = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "captains:set",
  tag: "captain.set",
});

export const ensureCaptain = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "captain.ensure",
  tag: "captain.ensure",
});

export const configureCaptains = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "captain.configure",
  tag: "captain.configure",
});

export const enableHome = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "home.enable",
  tag: "home.enable",
});

export const disableHome = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "home.disable",
  tag: "home.disable",
});

export const captainRouting = createGuardedEnvironmentRpcQuery(connectionAtomRuntime, {
  label: "captain.routing",
  tag: "captain.routing",
  idleTtlMs: 0,
});

export const captainReceipts = createGuardedEnvironmentRpcQuery(connectionAtomRuntime, {
  label: "captain.receipts",
  tag: "captain.receipts",
  idleTtlMs: 0,
});

export const homeFailover = createGuardedEnvironmentRpcQuery(connectionAtomRuntime, {
  label: "home.failover",
  tag: "home.failover",
  idleTtlMs: 0,
});

export const configureFailover = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "home.failover.configure",
  tag: "home.failover.configure",
});
