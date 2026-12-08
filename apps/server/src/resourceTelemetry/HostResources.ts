// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect has no free-space query.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import type {
  HostPressure,
  HostPressureAgent,
  HostPressureLevel,
  HostPressureSevereSince,
  HostResourcesSnapshot,
} from "@t3tools/contracts";
import { CALM_HOST_PRESSURE, HOST_PRESSURE_KINDS, ThreadId } from "@t3tools/contracts";
import * as AgentScope from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as Config from "../config.ts";
import * as NativeTelemetryClient from "./NativeTelemetryClient.ts";

export class HostResources extends Context.Service<
  HostResources,
  {
    readonly read: Effect.Effect<HostResourcesSnapshot>;
    /** Changes only; samples while someone listens. */
    readonly pressure: Stream.Stream<HostPressure>;
    /** The latest pressure, sampling once when nobody listens. */
    readonly readPressure: Effect.Effect<HostPressure>;
  }
>()("t3/resourceTelemetry/HostResources") {}

// Linux CPU list syntax, as in Cpus_allowed_list: "0-3,8,10-11".
function parseCpuList(list: string): ReadonlySet<number> | null {
  const cpus = new Set<number>();
  for (const range of list.split(",")) {
    const match = /^(\d+)(?:-(\d+))?$/.exec(range.trim());
    if (!match) return null;
    for (let cpu = Number(match[1]); cpu <= Number(match[2] ?? match[1]); cpu++) cpus.add(cpu);
  }
  return cpus;
}

// os.cpus() compacts online CPUs, so its indices are not CPU ids; /proc/stat lines are keyed.
function pinnedCpu(stat: string, allowed: ReadonlySet<number>) {
  const cpu = { idle: 0, total: 0, count: 0 };
  for (const [, id, fields] of stat.matchAll(/^cpu(\d+) (.+)$/gm)) {
    if (!allowed.has(Number(id))) continue;
    const counters = (fields ?? "").trim().split(/\s+/).map(Number);
    const at = (index: number) => counters[index] ?? 0;
    // user nice system idle iowait irq softirq steal
    const idle = at(3) + at(4);
    cpu.idle += idle;
    cpu.total += idle + at(0) + at(1) + at(2) + at(5) + at(6) + at(7);
    cpu.count++;
  }
  return cpu.count > 0 ? cpu : null;
}

function readCpu() {
  const cpus = NodeOS.cpus();
  const cpu = cpus.reduce(
    (sum, { times }) => ({
      idle: sum.idle + times.idle,
      total: sum.total + times.user + times.nice + times.sys + times.idle + times.irq,
    }),
    { idle: 0, total: 0 },
  );
  return { ...cpu, count: cpus.length };
}

interface CpuLimit {
  /** CPUs the cgroup's cpu.max allows, and the cgroup's usage_usec. */
  readonly quota: number | null;
  readonly usage: number | null;
}

/** CPU time so far on the CPUs the server may use, and what its own cgroup has used of its quota. */
type CpuReading = ReturnType<typeof readCpu> &
  CpuLimit & {
    /** Cgroups above the server's that have a cpu.max, by path: their limit holds the server too. */
    readonly ancestors: ReadonlyMap<string, CpuLimit>;
    readonly at: number;
  };

/**
 * Share of CPU time idle between two readings. A cgroup at its quota has none left however idle
 * the host is, so the smallest share among the host, the server's cgroup and those above it counts.
 */
function cpuIdleBetween(before: CpuReading | null, after: CpuReading | null): number | null {
  if (
    before === null ||
    after === null ||
    after.at - before.at > CPU_SAMPLE_MAX_AGE_MS ||
    before.count !== after.count ||
    after.total <= before.total ||
    after.idle < before.idle
  ) {
    return null;
  }
  const elapsedMicros = (after.at - before.at) * 1000;
  const idleUnder = (earlier: CpuLimit | undefined, limit: CpuLimit) =>
    limit.quota === null ||
    limit.usage === null ||
    earlier === undefined ||
    earlier.usage === null ||
    elapsedMicros <= 0
      ? 1
      : 1 - (limit.usage - earlier.usage) / elapsedMicros / Math.min(limit.quota, after.count);
  return Math.max(
    0,
    Math.min(
      (after.idle - before.idle) / (after.total - before.total),
      idleUnder(before, after),
      ...Array.from(after.ancestors, ([path, limit]) =>
        idleUnder(before.ancestors.get(path), limit),
      ),
    ),
  );
}

function darwinAvailableMemory(output: string): number | null {
  const pageSize = /page size of (\d+) bytes/.exec(output)?.[1];
  const free = /^Pages free:\s+(\d+)\./m.exec(output)?.[1];
  const inactive = /^Pages inactive:\s+(\d+)\./m.exec(output)?.[1];
  const speculative = /^Pages speculative:\s+(\d+)\./m.exec(output)?.[1];
  if (!pageSize || !free || !inactive || !speculative) return null;
  // vm_stat excludes speculative from free; add it once, without overlapping purgeable pages.
  const available = (Number(free) + Number(inactive) + Number(speculative)) * Number(pageSize);
  return Number.isSafeInteger(available) && Number(pageSize) > 0 ? available : null;
}

/** A PSI file's `some` or `full` average over 10 or 60 s, in percent. */
export function psiAverage(
  text: string,
  kind: "some" | "full",
  window: "avg10" | "avg60",
): number | null {
  const value = new RegExp(`^${kind} .*\\b${window}=(\\d+(?:\\.\\d+)?)`, "m").exec(text)?.[1];
  return value === undefined ? null : Number(value);
}

export interface BlockDeviceSample {
  readonly busyMs: number;
  readonly inFlight: boolean;
}

export interface BlockReading {
  readonly at: number;
  readonly devices: ReadonlyMap<string, BlockDeviceSample> | null;
}

/**
 * `/proc/diskstats` over whole devices (partitions repeat theirs): an upper bound on each
 * device's milliseconds with I/O in flight. Before Linux 6.10 `io_ticks` drops time when a
 * request starts beside a running one, so completed-request time stands in: looser, never below.
 */
export function blockDeviceActivity(
  diskstats: string,
  devices: ReadonlySet<string>,
  kernelRelease: string,
): ReadonlyMap<string, BlockDeviceSample> | null {
  const [major = 0, minor = 0] = kernelRelease.split(".").map((part) => Number.parseInt(part, 10));
  const busyField = major > 6 || (major === 6 && minor >= 10) ? 12 : 13;
  const result = new Map<string, BlockDeviceSample>();
  for (const line of diskstats.split("\n")) {
    const fields = line.trim().split(/\s+/);
    const name = fields[2] ?? "";
    const requests = Number(fields[11]);
    const busyMs = Number(fields[busyField]);
    if (!devices.has(name) || !Number.isFinite(requests) || !Number.isFinite(busyMs)) {
      continue;
    }
    result.set(name, { busyMs, inFlight: requests > 0 });
  }
  return result.size > 0 ? result : null;
}

/**
 * Upper bound, in percent, on the share of the readings' span that local block devices had I/O
 * in flight. Disjoint busy devices add up within each interval, capped at the interval length.
 * Null when readings cannot bound the span (unreadable stats or a counter reset).
 */
export function blockBusyPercent(readings: ReadonlyArray<BlockReading>): number | null {
  const first = readings[0];
  const last = readings.at(-1);
  if (!first || !last || last.at <= first.at) return null;
  let busyMs = 0;
  for (let index = 0; index < readings.length; index++) {
    const reading = readings[index]!;
    if (reading.devices === null) return null;
    if (index === 0) continue;
    const before = readings[index - 1]!;
    if (before.devices === null) return null;
    const elapsed = reading.at - before.at;
    if (elapsed <= 0) continue;
    let intervalBusyMs = 0;
    for (const [name, current] of reading.devices) {
      const earlier = before.devices.get(name);
      if (earlier === undefined) {
        if (current.inFlight) intervalBusyMs += elapsed;
        continue;
      }
      if (current.busyMs < earlier.busyMs) return null;
      // Neither counter moves while a lone request hangs, so staying in flight fills the interval.
      intervalBusyMs +=
        earlier.inFlight && current.inFlight
          ? elapsed
          : Math.min(elapsed, current.busyMs - earlier.busyMs);
    }
    busyMs += Math.min(elapsed, intervalBusyMs);
  }
  return Math.min(100, (busyMs / (last.at - first.at)) * 100);
}

// Types on an anonymous device (major 0) whose waits still end at a block device, or nowhere.
const LOCAL_ANONYMOUS_FILESYSTEMS = new Set([
  "autofs",
  "bcachefs",
  "binder",
  "binfmt_misc",
  "bpf",
  "btrfs",
  "cgroup",
  "cgroup2",
  "configfs",
  "debugfs",
  "devpts",
  "devtmpfs",
  "ecryptfs",
  "efivarfs",
  "fuse.lxcfs",
  // Passes documents through from other mounts, which are judged by their own rows.
  "fuse.portal",
  "fusectl",
  "hugetlbfs",
  "mqueue",
  "nfsd",
  "nsfs",
  "overlay",
  "proc",
  "pstore",
  "ramfs",
  "rootfs",
  "rpc_pipefs",
  "securityfs",
  "selinuxfs",
  "sysfs",
  "tmpfs",
  "tracefs",
  "zfs",
]);

/**
 * Whether `/proc/self/mountinfo` has a mount whose stalls may never reach a block device
 * (NFS, CIFS, 9p, virtiofs, FUSE). Checked only when the agents slice is unavailable.
 */
export function mountsOffBlockDevices(mountinfo: string, ownAppDir?: string): boolean {
  const mounts = mountinfo.split("\n").filter((line) => line.trim() !== "");
  if (mounts.length === 0) return true;
  const normalizedAppDir = ownAppDir?.replace(/\/+$/, "") || undefined;
  for (const line of mounts) {
    const mount = /^\d+ \d+ (\d+):\d+ \S+ (\S+) .*? - (\S+) /.exec(line);
    if (!mount) return true;
    if (mount[1] !== "0") continue;
    const type = mount[3]!;
    const mountPoint = mount[2]!.replace(/\\(\d{3})/g, (_, octal: string) =>
      String.fromCharCode(Number.parseInt(octal, 8)),
    );
    // The AppImage this server runs from is a FUSE mount of a local file.
    if (
      normalizedAppDir !== undefined &&
      type.startsWith("fuse.") &&
      mountPoint === normalizedAppDir
    ) {
      continue;
    }
    if (!LOCAL_ANONYMOUS_FILESYSTEMS.has(type)) return true;
  }
  return false;
}

const unescapeMountField = (field: string) =>
  field.replace(/\\(\d{3})/g, (_, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)));

export interface MountDevice {
  /** `major:minor`; anonymous (major 0) for filesystems such as btrfs. */
  readonly device: string;
  readonly source: string;
}

/** The mount holding each directory in `/proc/self/mountinfo`; a later mount on a path hides earlier ones. */
export function mountDevicesOf(
  mountinfo: string,
  dirs: ReadonlyArray<string>,
): ReadonlyArray<MountDevice> {
  const mounts = mountinfo.split("\n").flatMap((line) => {
    const mount = /^\d+ \d+ (\d+:\d+) \S+ (\S+) .*? - \S+ (\S+)/.exec(line);
    return mount
      ? [
          {
            device: mount[1]!,
            point: unescapeMountField(mount[2]!),
            source: unescapeMountField(mount[3]!),
          },
        ]
      : [];
  });
  const found = new Map<string, MountDevice>();
  for (const dir of dirs) {
    const path = dir.replace(/(.)\/+$/, "$1");
    let deepest: (typeof mounts)[number] | undefined;
    for (const mount of mounts) {
      const inside =
        path === mount.point || path.startsWith(mount.point === "/" ? "/" : `${mount.point}/`);
      if (inside && (deepest === undefined || mount.point.length >= deepest.point.length)) {
        deepest = mount;
      }
    }
    if (deepest) found.set(deepest.device, { device: deepest.device, source: deepest.source });
  }
  return [...found.values()];
}

/**
 * The whole disks in `/sys/block` behind block devices. A partition stands for its disk, and a
 * dm or md device for the devices in its `slaves/`, so a stacked device is not counted twice.
 */
export function backingBlockDevices(
  names: Iterable<string>,
  disks: ReadonlySet<string>,
  slaves: ReadonlyMap<string, ReadonlyArray<string>>,
): ReadonlySet<string> {
  const backing = new Set<string>();
  const seen = new Set<string>();
  const visit = (name: string) => {
    const disk = disks.has(name)
      ? name
      : [...disks]
          .filter((candidate) => name.startsWith(candidate))
          .filter((candidate) => /^p?\d+$/.test(name.slice(candidate.length)))
          .toSorted((left, right) => right.length - left.length)[0];
    if (disk === undefined || seen.has(disk)) return;
    seen.add(disk);
    const under = slaves.get(disk) ?? [];
    if (under.length === 0) backing.add(disk);
    for (const slave of under) visit(slave);
  };
  for (const name of names) visit(name);
  return backing;
}

export interface PressureSample {
  /** Linux PSI avg10 percentages for memory. */
  readonly memorySome: number | null;
  readonly memoryFull: number | null;
  readonly agentsMemoryFull: number | null;
  /** Linux MemAvailable over MemTotal. */
  readonly memoryAvailableShare: number | null;
  /** macOS `kern.memorystatus_vm_pressure_level`: 1 normal, 2 warning, 4 critical. */
  readonly darwinMemoryLevel: number | null;
  /** Linux PSI avg60 percentages; a minute, so a build's burst is not an overload. */
  readonly cpuSome: number | null;
  readonly ioFull: number | null;
  readonly agentsIoFull: number | null;
  /**
   * Upper bound on the share of the last minute block devices had I/O in flight: the disks under
   * T3's data while the agents slice is read, otherwise every local one.
   */
  readonly blockBusy: number | null;
  /** One-minute load average per CPU, where PSI is missing. */
  readonly loadPerCpu: number | null;
  /** Share of CPU time idle since the previous sample. */
  readonly cpuIdle: number | null;
  readonly diskFreeBytes: number | null;
  readonly diskTotalBytes: number | null;
}

export interface PressureLevels {
  readonly memory: HostPressureLevel;
  readonly cpu: HostPressureLevel;
  readonly io: HostPressureLevel;
  readonly disk: HostPressureLevel;
}

export const CALM: PressureLevels = { memory: "none", cpu: "none", io: "none", disk: "none" };

const RANK = { none: 0, elevated: 1, severe: 2 } as const;
// A level is left only well below where it was entered, so it does not flicker.
const EXIT_RATIO = 0.4;
const SATURATED_CPU_IDLE = 0.1;
const SHORT_MEMORY_SHARE = 0.1;
const IO_ELEVATED = 10;
const IO_SEVERE = 30;
const GiB = 1024 ** 3;

const worst = (levels: ReadonlyArray<HostPressureLevel>): HostPressureLevel =>
  levels.reduce((left, right) => (RANK[right] > RANK[left] ? right : left), "none");

function grade(
  previous: HostPressureLevel,
  value: number | null,
  elevated: number,
  severe: number,
): HostPressureLevel {
  if (value === null) return "none";
  const holds = (level: HostPressureLevel, threshold: number) =>
    value >= (RANK[previous] >= RANK[level] ? threshold * EXIT_RATIO : threshold);
  if (holds("severe", severe)) return "severe";
  return holds("elevated", elevated) ? "elevated" : "none";
}

const cpuPsiLevel = (previous: HostPressureLevel, cpuSome: number) =>
  grade(previous, cpuSome, 25, 60);

/**
 * Waiting work counts as CPU overload only while the CPUs are nearly all busy, with the same
 * hysteresis. Load also counts disk waits, and host PSI also counts a cgroup outside T3 held at
 * its own cpu.max.
 */
function whileCpusBusy(
  previous: HostPressureLevel,
  level: HostPressureLevel,
  idle: number,
): HostPressureLevel {
  const busy = (at: HostPressureLevel) =>
    idle < (RANK[previous] >= RANK[at] ? SATURATED_CPU_IDLE / EXIT_RATIO : SATURATED_CPU_IDLE);
  if (level === "severe" && busy("severe")) return "severe";
  return level !== "none" && busy("elevated") ? "elevated" : "none";
}

function diskLevel(previous: HostPressureLevel, free: number, total: number): HostPressureLevel {
  const below = (level: HostPressureLevel, limit: number) =>
    free < (RANK[previous] >= RANK[level] ? limit * 1.25 : limit);
  if (below("severe", Math.min(5 * GiB, total * 0.05))) return "severe";
  return below("elevated", Math.min(20 * GiB, total * 0.15)) ? "elevated" : "none";
}

/**
 * `full` means every task waited. The agents slice is throttled first, so it gets looser
 * thresholds. Host PSI also rises for a cgroup outside T3 stalled at its own limit, so beside
 * the slice it counts only while memory is short. An unreadable kind keeps its level.
 */
export function nextPressureLevels(
  previous: PressureLevels,
  sample: PressureSample,
): PressureLevels {
  const memoryRead =
    sample.memorySome !== null ||
    sample.memoryFull !== null ||
    sample.agentsMemoryFull !== null ||
    sample.darwinMemoryLevel !== null;
  // No hysteresis: the memory level also follows the agents slice, so it cannot hold this gate open.
  const hostMemoryCounts =
    sample.agentsMemoryFull === null ||
    sample.memoryAvailableShare === null ||
    sample.memoryAvailableShare < SHORT_MEMORY_SHARE;
  const memory = memoryRead
    ? worst([
        hostMemoryCounts
          ? grade(previous.memory, sample.memorySome, 10, Number.POSITIVE_INFINITY)
          : "none",
        hostMemoryCounts ? grade(previous.memory, sample.memoryFull, 2, 10) : "none",
        grade(previous.memory, sample.agentsMemoryFull, 5, 20),
        sample.darwinMemoryLevel === null
          ? "none"
          : sample.darwinMemoryLevel >= 4
            ? "severe"
            : sample.darwinMemoryLevel >= 2
              ? "elevated"
              : "none",
      ])
    : previous.memory;
  const cpu =
    sample.cpuSome !== null
      ? sample.cpuIdle === null
        ? cpuPsiLevel(previous.cpu, sample.cpuSome)
        : whileCpusBusy(previous.cpu, cpuPsiLevel(previous.cpu, sample.cpuSome), sample.cpuIdle)
      : sample.loadPerCpu !== null && sample.cpuIdle !== null
        ? whileCpusBusy(
            previous.cpu,
            grade(previous.cpu, sample.loadPerCpu, 1.5, 3),
            sample.cpuIdle,
          )
        : previous.cpu;
  // Host io PSI also counts waits with no storage at work (e.g. idle io_uring pollers like
  // Ghostty) and, beside the agents slice, other services' disks, so it is capped by `blockBusy`;
  // the agents slice still catches stalls on network or FUSE mounts and cgroup io.max limits.
  const hostIo =
    sample.ioFull === null
      ? null
      : sample.blockBusy === null
        ? sample.ioFull
        : Math.min(sample.ioFull, sample.blockBusy);
  const io =
    hostIo !== null || sample.agentsIoFull !== null
      ? worst([
          grade(previous.io, hostIo, IO_ELEVATED, IO_SEVERE),
          grade(previous.io, sample.agentsIoFull, IO_ELEVATED, IO_SEVERE),
        ])
      : previous.io;
  const disk =
    sample.diskFreeBytes === null || sample.diskTotalBytes === null
      ? previous.disk
      : diskLevel(previous.disk, sample.diskFreeBytes, sample.diskTotalBytes);
  return { memory, cpu, io, disk };
}

const PRESSURE_INTERVAL = "5 seconds";
// Sampling stops while nobody listens; after a longer gap a problem may have cleared and returned.
const EPISODE_GAP_MS = 30_000;
const MAX_UNREAD_PRESSURE_SAMPLES = 6;
const HEAVIEST_AGENT_COUNT = 3;
const CPU_SAMPLE_MAX_AGE_MS = 30_000;
const BLOCK_BUSY_WINDOW_MS = 60_000;

/** Up to about an eighth coarser, so ordinary growth does not push an update every sample. */
export function roundCoarsely(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes <= 0) return 0;
  const step = 2 ** Math.max(20, Math.floor(Math.log2(bytes)) - 3);
  return Math.ceil(bytes / step) * step;
}

/** Half a core below two cores, whole cores above; a busy agent never reads as 0 cores. */
function roundCores(cores: number): number {
  if (!Number.isFinite(cores) || cores <= 0) return 0;
  return cores < 2 ? Math.max(0.5, Math.round(cores * 2) / 2) : Math.round(cores);
}

/** Ranked by exact size: rounding first would tie close agents and could drop the largest. */
export function heaviestAgents(
  agents: ReadonlyArray<HostPressureAgent>,
  by: "memory" | "cpu",
): ReadonlyArray<HostPressureAgent> {
  const size = (agent: HostPressureAgent) =>
    by === "memory" ? agent.memoryBytes : (agent.cpuCores ?? 0);
  return agents
    .filter((agent) => size(agent) > 0)
    .toSorted((left, right) => size(right) - size(left))
    .slice(0, HEAVIEST_AGENT_COUNT)
    .map((agent) => ({
      ...agent,
      memoryBytes: roundCoarsely(agent.memoryBytes),
      cpuCores: agent.cpuCores === null ? null : roundCores(agent.cpuCores),
    }));
}

const CGROUP_ROOT = "/sys/fs/cgroup";

function cgroupNumber(text: string, pattern: RegExp): number | null {
  const value = pattern.exec(text)?.[1];
  return value === undefined ? null : Number(value);
}

const make = Effect.fn("makeHostResources")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  const kernelRelease = yield* HostProcess.KernelRelease;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const agentScope = yield* AgentScope.AgentScope;
  const nativeTelemetry = yield* NativeTelemetryClient.NativeTelemetryClient;
  const config = yield* Config.ServerConfig;
  const levels = yield* Ref.make(CALM);
  const severeSince = yield* Ref.make<HostPressureSevereSince>({});
  const lastSampledAt = yield* Ref.make<number | null>(null);
  const unreadSamples = yield* Ref.make({ memory: 0, cpu: 0, io: 0, disk: 0 });
  const lastHostCpu = yield* Ref.make<CpuReading | null>(null);
  const blockReadings = yield* Ref.make<ReadonlyArray<BlockReading>>([]);
  const blockReadingsDisks = yield* Ref.make("");
  const lastAgentCpu = yield* Ref.make<{
    readonly at: number;
    readonly usage: ReadonlyMap<string, number>;
  } | null>(null);

  const readFile = (path: string) => fs.readFileString(path).pipe(Effect.orElseSucceed(() => ""));

  // cgroup v2 only; the server's own cgroup, which is `/` inside a container.
  const serverCgroup = Effect.gen(function* () {
    const path =
      platform === "linux"
        ? /^0::(\/.*)$/m.exec(yield* readFile("/proc/self/cgroup"))?.[1]
        : undefined;
    return path === undefined ? null : `${CGROUP_ROOT}${path.replace(/\/$/, "")}`;
  });

  const readCpuLimit = Effect.fnUntraced(function* (cgroup: string | null) {
    const cpuMax = cgroup
      ? /^(\d+) (\d+)$/.exec((yield* readFile(`${cgroup}/cpu.max`)).trim())
      : null;
    return {
      quota: cpuMax ? Number(cpuMax[1]) / Number(cpuMax[2]) : null,
      usage: cpuMax
        ? cgroupNumber(yield* readFile(`${cgroup}/cpu.stat`), /^usage_usec (\d+)$/m)
        : null,
    } satisfies CpuLimit;
  });

  const readServerCpu = Effect.fnUntraced(function* (
    cgroup: string | null,
    options?: { readonly ancestors: boolean },
  ) {
    // Affinity (cpuset) pins the server to some CPUs; idle CPUs outside it are of no use.
    const allowedCpus =
      platform === "linux"
        ? parseCpuList(
            /^Cpus_allowed_list:\s*(\S+)$/m.exec(yield* readFile("/proc/self/status"))?.[1] ?? "",
          )
        : null;
    const cpu =
      (allowedCpus ? pinnedCpu(yield* readFile("/proc/stat"), allowedCpus) : null) ?? readCpu();
    const ancestors = new Map<string, CpuLimit>();
    if (cgroup !== null && options?.ancestors) {
      for (
        let parent = cgroup.slice(0, cgroup.lastIndexOf("/"));
        parent.length >= CGROUP_ROOT.length;
        parent = parent.slice(0, parent.lastIndexOf("/"))
      ) {
        const limit = yield* readCpuLimit(parent);
        if (limit.quota !== null) ancestors.set(parent, limit);
      }
    }
    return {
      ...cpu,
      ...(yield* readCpuLimit(cgroup)),
      ancestors,
      at: yield* Clock.currentTimeMillis,
    } satisfies CpuReading;
  });

  // libuv cannot cancel a started `statfs`, so a hung mount gets at most one in flight.
  const pendingStatfs = new Set<string>();
  const readDiskSpace = (directory: string) =>
    Effect.promise(() => {
      if (pendingStatfs.has(directory)) return Promise.resolve(null);
      pendingStatfs.add(directory);
      // An unreadable volume is reported as unknown, not as an error.
      return NodeFSP.statfs(directory)
        .catch(() => null)
        .finally(() => pendingStatfs.delete(directory));
    }).pipe(
      // A hung network mount must not hold the sample.
      Effect.timeoutOption("1 second"),
      Effect.map((stats) =>
        stats._tag === "Some" && stats.value !== null
          ? {
              free: stats.value.bavail * stats.value.bsize,
              total: stats.value.blocks * stats.value.bsize,
            }
          : null,
      ),
    );

  // The volume under the most pressure decides, so a severe small volume is not hidden by a larger one.
  const diskSpace = Effect.gen(function* () {
    const previous = (yield* Ref.get(levels)).disk;
    const volumes = yield* Effect.forEach(
      [...new Set([config.baseDir, config.worktreesDir])],
      readDiskSpace,
      { concurrency: "unbounded" },
    );
    const rank = (volume: { free: number; total: number }) =>
      RANK[diskLevel(previous, volume.free, volume.total)];
    return volumes.reduce<{ free: number; total: number } | null>(
      (chosen, volume) =>
        volume !== null &&
        (chosen === null ||
          rank(volume) > rank(chosen) ||
          (rank(volume) === rank(chosen) && volume.free < chosen.free))
          ? volume
          : chosen,
      null,
    );
  });

  const hasIoMax = Effect.fnUntraced(function* (cgroup: string | null) {
    if (cgroup === null) return false;
    for (
      let current = cgroup;
      current.length >= CGROUP_ROOT.length;
      current = current.slice(0, current.lastIndexOf("/"))
    ) {
      if (/(?:rbps|wbps|riops|wiops)=\d+/.test(yield* readFile(`${current}/io.max`))) return true;
      if (current === CGROUP_ROOT) break;
    }
    return false;
  });

  const readBlockDevices = Effect.fnUntraced(function* (names: ReadonlySet<string>) {
    const devices =
      names.size === 0
        ? null
        : blockDeviceActivity(yield* readFile("/proc/diskstats"), names, kernelRelease);
    return {
      at: yield* Clock.currentTimeMillis,
      devices,
    } satisfies BlockReading;
  });

  // Null when a directory's device cannot be found, e.g. on ZFS or a network mount.
  const readT3BlockDevices = Effect.fnUntraced(function* (disks: ReadonlySet<string>) {
    const mounts = mountDevicesOf(yield* readFile("/proc/self/mountinfo"), [
      config.baseDir,
      config.worktreesDir,
    ]);
    const names: Array<string> = [];
    for (const mount of mounts) {
      const uevent = yield* readFile(`/sys/dev/block/${mount.device}/uevent`);
      const name =
        /^DEVNAME=(\S+)$/m.exec(uevent)?.[1] ??
        (mount.source.startsWith("/dev/") ? mount.source.slice(5) : undefined);
      if (name === undefined) return null;
      names.push(name);
    }
    const stacked = yield* Effect.forEach(
      [...disks].filter((disk) => /^(?:dm-|md)/.test(disk)),
      (disk) =>
        fs.readDirectory(`/sys/block/${disk}/slaves`).pipe(
          Effect.orElseSucceed((): ReadonlyArray<string> => []),
          Effect.map((under) => [disk, under] as const),
        ),
    );
    const slaves = new Map(stacked);
    const perMount = names.map((name) => backingBlockDevices([name], disks, slaves));
    return perMount.length === 0 || perMount.some((backing) => backing.size === 0)
      ? null
      : new Set(perMount.flatMap((backing) => [...backing]));
  });

  // Untraced: it runs every few seconds while a client listens.
  const samplePressure = Effect.fnUntraced(function* () {
    const linux = platform === "linux";
    const agents = linux ? yield* agentScope.controlGroups : undefined;
    const memoryPsi = linux ? yield* readFile("/proc/pressure/memory") : "";
    const cpuPsi = linux ? yield* readFile("/proc/pressure/cpu") : "";
    // `/proc/pressure/io` is host-wide inside a container; the root cgroup reports only it.
    const ioPsi = linux
      ? (yield* readFile(`${CGROUP_ROOT}/io.pressure`)) || (yield* readFile("/proc/pressure/io"))
      : "";
    const agentsPsi =
      agents === undefined ? "" : yield* readFile(`${CGROUP_ROOT}${agents.slice}/memory.pressure`);
    const agentsIoPsi =
      agents === undefined ? "" : yield* readFile(`${CGROUP_ROOT}${agents.slice}/io.pressure`);
    const meminfo = agents === undefined ? "" : yield* readFile("/proc/meminfo");
    const memoryAvailable = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(meminfo)?.[1];
    const memoryTotal = /^MemTotal:\s+(\d+)\s+kB$/m.exec(meminfo)?.[1];
    // The running sidecar reads it: under pressure a newly spawned `sysctl` may never start.
    const darwinMemoryLevel =
      platform === "darwin"
        ? yield* nativeTelemetry.memoryPressureLevel.pipe(Effect.orElseSucceed(() => null))
        : null;
    const cpuSome = psiAverage(cpuPsi, "some", "avg60");
    const ioFull = psiAverage(ioPsi, "full", "avg60");
    const agentsIoFull = psiAverage(agentsIoPsi, "full", "avg60");
    // Windows reports a zero load average, which would read as calm.
    const loadPerCpu =
      cpuSome === null && platform !== "win32"
        ? NodeOS.loadavg()[0]! / Math.max(1, NodeOS.availableParallelism())
        : null;
    const previous = yield* Ref.get(levels);
    // Host PSI also counts tasks a cgroup outside T3 holds back at its own cpu.max, so a level it
    // would raise is checked against the CPUs and the quotas the server itself has.
    const needsCpuCgroup = cpuSome !== null && cpuPsiLevel(previous.cpu, cpuSome) !== "none";
    const needsIoCgroup = ioFull !== null && agentsIoFull === null;
    const resolvedCgroup = needsCpuCgroup || needsIoCgroup ? yield* serverCgroup : null;
    const cgroup = needsCpuCgroup ? resolvedCgroup : undefined;
    // Without the agents slice, off-block-device mounts or a cgroup io.max throttle can stall T3
    // while local disks are idle, so only cap host I/O PSI when neither is present.
    const canCapHostIo =
      ioFull !== null &&
      (agentsIoFull !== null ||
        (!(yield* hasIoMax(resolvedCgroup)) &&
          !mountsOffBlockDevices(yield* readFile("/proc/self/mountinfo"), environment.APPDIR)));
    // Load can far exceed busy CPUs (Linux counts disk waits; a swapping Mac read 9.6 on 8 cores
    // at 85% idle), so it means work waits for a CPU only while the CPUs are nearly all busy.
    let hostCpu =
      loadPerCpu !== null
        ? {
            ...readCpu(),
            quota: null,
            usage: null,
            ancestors: new Map<string, CpuLimit>(),
            at: yield* Clock.currentTimeMillis,
          }
        : cgroup !== undefined
          ? yield* readServerCpu(cgroup, { ancestors: true })
          : null;
    let cpuIdle = cpuIdleBetween(yield* Ref.get(lastHostCpu), hostCpu);
    // Beside the agents slice, host PSI counts only as far as the disks under T3's data are busy:
    // a job outside T3 saturating its own disk stalls the host, not the agents.
    const allDisks = canCapHostIo
      ? new Set(yield* fs.readDirectory("/sys/block").pipe(Effect.orElseSucceed(() => [])))
      : new Set<string>();
    const measuredDisks =
      (canCapHostIo && agentsIoFull !== null ? yield* readT3BlockDevices(allDisks) : null) ??
      allDisks;
    const measuredKey = [...measuredDisks].toSorted().join(" ");
    const sameDisks = (yield* Ref.getAndSet(blockReadingsDisks, measuredKey)) === measuredKey;
    const firstBlockReading = canCapHostIo ? yield* readBlockDevices(measuredDisks) : null;
    const keptBlockReadings =
      firstBlockReading === null || !sameDisks
        ? []
        : (yield* Ref.get(blockReadings)).filter(
            (earlier) => firstBlockReading.at - earlier.at <= BLOCK_BUSY_WINDOW_MS,
          );
    const needsCpuFollowup = cgroup !== undefined && cpuIdle === null;
    const needsIoFollowup =
      firstBlockReading !== null &&
      firstBlockReading.devices !== null &&
      keptBlockReadings.length === 0 &&
      ioFull !== null &&
      ioFull >= IO_ELEVATED * EXIT_RATIO;
    if (needsCpuFollowup || needsIoFollowup) {
      // No recent reading to compare with, as on the first sample: take a second one now.
      yield* Effect.sleep("200 millis");
    }
    if (needsCpuFollowup) {
      const earlier = hostCpu;
      hostCpu = yield* readServerCpu(cgroup, { ancestors: true });
      cpuIdle = cpuIdleBetween(earlier, hostCpu);
    }
    yield* Ref.set(lastHostCpu, hostCpu);
    let blockBusy: number | null = null;
    if (firstBlockReading !== null) {
      const nextBlockReadings = needsIoFollowup
        ? [firstBlockReading, yield* readBlockDevices(measuredDisks)]
        : [...keptBlockReadings, firstBlockReading];
      yield* Ref.set(blockReadings, nextBlockReadings);
      blockBusy = blockBusyPercent(nextBlockReadings);
    } else {
      yield* Ref.set(blockReadings, []);
    }
    const disk = yield* diskSpace;
    const sample: PressureSample = {
      memorySome: psiAverage(memoryPsi, "some", "avg10"),
      memoryFull: psiAverage(memoryPsi, "full", "avg10"),
      agentsMemoryFull: psiAverage(agentsPsi, "full", "avg10"),
      memoryAvailableShare:
        memoryAvailable === undefined || memoryTotal === undefined || Number(memoryTotal) === 0
          ? null
          : Number(memoryAvailable) / Number(memoryTotal),
      darwinMemoryLevel,
      cpuSome,
      ioFull,
      agentsIoFull,
      blockBusy,
      loadPerCpu,
      cpuIdle,
      diskFreeBytes: disk?.free ?? null,
      diskTotalBytes: disk?.total ?? null,
    };
    const unread = yield* Ref.updateAndGet(unreadSamples, (counts) => ({
      memory:
        sample.memorySome === null &&
        sample.memoryFull === null &&
        sample.agentsMemoryFull === null &&
        darwinMemoryLevel === null
          ? counts.memory + 1
          : 0,
      cpu: cpuSome === null && (loadPerCpu === null || cpuIdle === null) ? counts.cpu + 1 : 0,
      io: sample.ioFull === null && sample.agentsIoFull === null ? counts.io + 1 : 0,
      disk: disk === null ? counts.disk + 1 : 0,
    }));
    const graded = nextPressureLevels(previous, sample);
    // A dead sidecar or a vanished mount must not leave a warning up long after it ended.
    const next = {
      memory: unread.memory >= MAX_UNREAD_PRESSURE_SAMPLES ? "none" : graded.memory,
      cpu: unread.cpu >= MAX_UNREAD_PRESSURE_SAMPLES ? "none" : graded.cpu,
      io: unread.io >= MAX_UNREAD_PRESSURE_SAMPLES ? "none" : graded.io,
      disk: unread.disk >= MAX_UNREAD_PRESSURE_SAMPLES ? "none" : graded.disk,
    } satisfies PressureLevels;
    yield* Ref.set(levels, next);
    const now = yield* Clock.currentTimeMillis;
    const sampledBefore = yield* Ref.getAndSet(lastSampledAt, now);
    const unwatched = sampledBefore === null || now - sampledBefore > EPISODE_GAP_MS;
    const since = yield* Ref.updateAndGet(severeSince, (previous) =>
      Object.fromEntries(
        HOST_PRESSURE_KINDS.flatMap((kind) =>
          next[kind] === "severe"
            ? [[kind, (unwatched ? undefined : previous[kind]) ?? now] as const]
            : [],
        ),
      ),
    );

    // CPU use is a difference of two readings, so it is read every sample while the scopes exist.
    const cpuUsage = new Map(
      agents === undefined
        ? []
        : yield* Effect.forEach(agents.scopes, (scope) =>
            readFile(`/sys/fs/cgroup${scope.path}/cpu.stat`).pipe(
              Effect.map(
                (stat) => [scope.path, cgroupNumber(stat, /^usage_usec (\d+)$/m)] as const,
              ),
            ),
          ),
    );
    const previousCpu = yield* Ref.getAndSet(lastAgentCpu, {
      at: now,
      usage: new Map(
        [...cpuUsage].flatMap(([path, usage]) => (usage === null ? [] : [[path, usage] as const])),
      ),
    });
    const elapsedMicros =
      previousCpu === null || now - previousCpu.at > CPU_SAMPLE_MAX_AGE_MS
        ? null
        : (now - previousCpu.at) * 1000;
    // The more pressured resource names the culprits; `hostPressureRanking` mirrors this.
    const rankBy =
      next.memory === "none" && next.cpu === "none"
        ? null
        : RANK[next.cpu] > RANK[next.memory]
          ? "cpu"
          : "memory";
    const agentUsage =
      rankBy === null || agents === undefined
        ? []
        : yield* Effect.forEach(agents.scopes, (scope) =>
            readFile(`/sys/fs/cgroup${scope.path}/memory.current`).pipe(
              Effect.map((text): HostPressureAgent => {
                const usage = cpuUsage.get(scope.path);
                const before = previousCpu?.usage.get(scope.path);
                return {
                  threadId: scope.threadId === undefined ? null : ThreadId.make(scope.threadId),
                  agent: scope.agent,
                  memoryBytes: Number(text.trim()) || 0,
                  cpuCores:
                    elapsedMicros === null ||
                    elapsedMicros <= 0 ||
                    usage === null ||
                    usage === undefined ||
                    before === undefined
                      ? null
                      : Math.max(0, usage - before) / elapsedMicros,
                };
              }),
            ),
          );
    return {
      ...next,
      diskFreeBytes: next.disk === "none" || disk === null ? null : roundCoarsely(disk.free),
      heaviestAgents: rankBy === null ? [] : heaviestAgents(agentUsage, rankBy),
      severeSince: since,
    } satisfies HostPressure;
  });

  const sample = Effect.fn("HostResources.sample")(function* () {
    const cgroup = yield* serverCgroup;
    const previousCpu = yield* readServerCpu(cgroup);
    yield* Effect.sleep("200 millis");
    const cpu = yield* readServerCpu(cgroup);
    const elapsedMicros = (cpu.at - previousCpu.at) * 1000;
    const totalDelta = cpu.total - previousCpu.total;
    const idleDelta = cpu.idle - previousCpu.idle;
    let cpuCount = cpu.count;
    const hostUtilization =
      previousCpu.count === cpu.count && totalDelta > 0 && idleDelta >= 0
        ? Math.min(1, Math.max(0, 1 - idleDelta / totalDelta))
        : null;
    let cpuUtilization = hostUtilization;
    if (cpu.quota !== null) {
      const capacity = Math.min(cpu.quota, cpu.count);
      cpuCount = Math.max(1, Math.floor(capacity));
      const cgroupIdle =
        previousCpu.usage !== null && cpu.usage !== null && elapsedMicros > 0
          ? capacity - (cpu.usage - previousCpu.usage) / elapsedMicros
          : null;
      // Agents can run in sibling cgroups (agentScope.ts), so a busy host still counts.
      const hostIdle = hostUtilization === null ? null : cpu.count * (1 - hostUtilization);
      const idle =
        cgroupIdle === null || hostIdle === null
          ? (cgroupIdle ?? hostIdle)
          : Math.min(cgroupIdle, hostIdle);
      cpuUtilization = idle === null ? null : Math.min(1, Math.max(0, 1 - idle / capacity));
    }

    let totalMemoryBytes = NodeOS.totalmem();
    // On Windows libuv returns GlobalMemoryStatusEx.ullAvailPhys, including standby memory.
    let availableMemoryBytes = NodeOS.freemem();
    if (platform === "linux") {
      const meminfo = yield* readFile("/proc/meminfo");
      const available = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(meminfo)?.[1];
      if (available) availableMemoryBytes = Number(available) * 1024;
    } else if (platform === "darwin") {
      const output = yield* spawner
        .string(ChildProcess.make("/usr/bin/vm_stat", [], { stdin: "ignore", stderr: "ignore" }))
        .pipe(
          Effect.timeout("1 second"),
          Effect.orElseSucceed(() => ""),
        );
      availableMemoryBytes = darwinAvailableMemory(output) ?? availableMemoryBytes;
    }
    const memoryMax = cgroup
      ? cgroupNumber(yield* readFile(`${cgroup}/memory.max`), /^(\d+)$/m)
      : null;
    const memoryCurrent =
      memoryMax === null
        ? null
        : cgroupNumber(yield* readFile(`${cgroup}/memory.current`), /^(\d+)$/m);
    // Without usage, a capped total would read as a near-empty cgroup; keep host values instead.
    if (memoryMax !== null && memoryCurrent !== null) {
      totalMemoryBytes = Math.min(totalMemoryBytes, memoryMax);
      // inactive_file is page cache the kernel reclaims before hitting memory.max.
      const stat = yield* readFile(`${cgroup}/memory.stat`);
      const reclaimable = cgroupNumber(stat, /^inactive_file (\d+)$/m) ?? 0;
      availableMemoryBytes = Math.min(
        availableMemoryBytes,
        memoryMax - (memoryCurrent - reclaimable),
      );
    }
    const disk = yield* diskSpace;
    return {
      sampledAt: DateTime.toEpochMillis(yield* DateTime.now),
      cpuUtilization,
      cpuCount,
      availableMemoryBytes: Math.min(totalMemoryBytes, Math.max(0, availableMemoryBytes)),
      totalMemoryBytes,
      diskFreeBytes: disk?.free ?? null,
      diskTotalBytes: disk?.total ?? null,
    };
  });

  const cache = yield* Cache.make({
    capacity: 1,
    lookup: (_key: "host") => sample(),
    timeToLive: "5 seconds",
  });
  const pressure = yield* Stream.fromEffectSchedule(
    samplePressure(),
    Schedule.spaced(PRESSURE_INTERVAL),
  ).pipe(
    Stream.changesWith((previous, next) => JSON.stringify(previous) === JSON.stringify(next)),
    Stream.share({ capacity: 1, strategy: "sliding", replay: 1 }),
  );
  const readPressure = Stream.runHead(pressure).pipe(
    Effect.map((latest) => (latest._tag === "Some" ? latest.value : CALM_HOST_PRESSURE)),
  );
  return HostResources.of({ read: Cache.get(cache, "host"), pressure, readPressure });
});

export const layer = Layer.effect(HostResources, make());
