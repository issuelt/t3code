import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, assert, describe, expect, it } from "@effect/vitest";
import type * as NodeOS from "node:os";
import * as AgentScope from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as Config from "../config.ts";
import * as HostResources from "./HostResources.ts";
import * as NativeTelemetryClient from "./NativeTelemetryClient.ts";

// An 8-CPU host; every cpus() call advances each CPU by 100 ms at `host.busy` utilization.
const host = vi.hoisted(() => ({
  busy: 0,
  reads: 0,
  load: 0,
  disk: { bavail: 512 * 1024 * 1024, blocks: 1024 * 1024 * 1024, bsize: 512 },
  worktreesDisk: null as { bavail: number; blocks: number; bsize: number } | null,
  hangStatfs: false,
  statfsCalls: 0,
}));
vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  statfs: (path: string) => {
    host.statfsCalls++;
    if (host.hangStatfs) return new Promise(() => {});
    const disk = path.endsWith("/worktrees") && host.worktreesDisk ? host.worktreesDisk : host.disk;
    return Promise.resolve({ ...disk });
  },
}));
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeOS>();
  return {
    ...actual,
    totalmem: () => 4 * 1024 ** 3,
    loadavg: () => [host.load, host.load, host.load],
    availableParallelism: () => 8,
    cpus: () => {
      const elapsed = 100 * host.reads++;
      const times = {
        user: elapsed * host.busy,
        nice: 0,
        sys: 0,
        idle: elapsed * (1 - host.busy),
        irq: 0,
      };
      return Array.from({ length: 8 }, () => ({ model: "test", speed: 1, times }));
    },
  };
});
const setup = (busy = 0) => {
  host.busy = busy;
  host.reads = 0;
  host.load = 0;
  host.disk = { bavail: 512 * 1024 * 1024, blocks: 1024 * 1024 * 1024, bsize: 512 };
  host.worktreesDisk = null;
  host.hangStatfs = false;
  host.statfsCalls = 0;
};

afterEach(() => {
  host.hangStatfs = false;
});

const layerConfig = Config.layerTest(process.cwd(), { prefix: "host-resources-" }).pipe(
  Layer.provide(NodeServices.layer),
);

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
const cgroup = "/sys/fs/cgroup/t3.slice/server.scope";
const unlimitedCgroup = {
  "/proc/self/cgroup": ["0::/t3.slice/server.scope\n"],
  "/proc/meminfo": [`MemTotal: ${4 * 1024 * 1024} kB\nMemAvailable: ${2 * 1024 * 1024} kB\n`],
  [`${cgroup}/cpu.max`]: ["max 100000\n"],
  [`${cgroup}/cpu.stat`]: ["usage_usec 5000000\n"],
  [`${cgroup}/memory.max`]: ["max\n"],
  [`${cgroup}/memory.current`]: [`${600 * MiB}\n`],
  [`${cgroup}/memory.stat`]: [`anon ${450 * MiB}\ninactive_file ${100 * MiB}\n`],
};

// Each path serves its values in order and repeats the last one.
const linuxHost = (files: Record<string, ReadonlyArray<string>>) => {
  const reads = new Map<string, number>();
  return HostResources.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        FileSystem.layerNoop({
          readFileString: (path) => {
            const values = files[path];
            if (!values) {
              return Effect.fail(
                PlatformError.systemError({
                  _tag: "NotFound",
                  module: "FileSystem",
                  method: "readFileString",
                  pathOrDescriptor: path,
                }),
              );
            }
            const index = reads.get(path) ?? 0;
            reads.set(path, index + 1);
            return Effect.succeed(values[Math.min(index, values.length - 1)]!);
          },
          readDirectory: (path) =>
            Effect.succeed([
              ...new Set(
                Object.keys(files)
                  .filter((file) => file.startsWith(`${path}/`))
                  .map((file) => file.slice(path.length + 1).split("/")[0]!),
              ),
            ]),
        }),
        Layer.succeed(HostProcess.Platform, "linux"),
        NativeTelemetryClient.layerTest(),
        layerConfig,
        Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.die("HostResources spawned on linux")),
        ),
      ),
    ),
  );
};

const read = Effect.gen(function* () {
  const host = yield* HostResources.HostResources;
  const fiber = yield* Effect.forkChild(host.read);
  yield* TestClock.adjust("200 millis");
  return yield* Fiber.join(fiber);
});

describe("HostResources.layer", () => {
  it.effect("reports the CPU quota and usage of the server's cgroup", () =>
    Effect.gen(function* () {
      setup();
      const snapshot = yield* read;

      // One CPU of quota, 150 ms of it used during the 200 ms sample.
      assert.strictEqual(snapshot.cpuCount, 1);
      assert.strictEqual(snapshot.cpuUtilization, 0.75);
    }).pipe(
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          [`${cgroup}/cpu.max`]: ["100000 100000\n"],
          [`${cgroup}/cpu.stat`]: [
            "usage_usec 5000000\nuser_usec 4000000\nsystem_usec 1000000\n",
            "usage_usec 5150000\nuser_usec 4100000\nsystem_usec 1050000\n",
          ],
        }),
      ),
    ),
  );

  it.effect("reports memory against the server cgroup's memory.max", () =>
    Effect.gen(function* () {
      setup();
      const snapshot = yield* read;

      assert.strictEqual(snapshot.totalMemoryBytes, GiB);
      // 600 MiB charged, of which 100 MiB is reclaimable page cache.
      assert.strictEqual(snapshot.availableMemoryBytes, GiB - 500 * MiB);
    }).pipe(
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          [`${cgroup}/memory.max`]: [`${GiB}\n`],
        }),
      ),
    ),
  );

  it.effect("counts a busy host against an idle, quota-limited server cgroup", () =>
    Effect.gen(function* () {
      // Agents in sibling cgroups keep the host 90% busy; the server's own cgroup is idle.
      setup(0.9);
      const snapshot = yield* read;

      assert.strictEqual(snapshot.cpuCount, 2);
      // Only 0.8 of 8 host CPUs are free, which is 60% of the 2-CPU quota in use.
      assert.closeTo(snapshot.cpuUtilization ?? Number.NaN, 0.6, 1e-9);
    }).pipe(
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          [`${cgroup}/cpu.max`]: ["200000 100000\n"],
        }),
      ),
    ),
  );

  it.effect("samples the CPUs the server is pinned to by id, not by os.cpus() index", () =>
    Effect.gen(function* () {
      setup();
      const snapshot = yield* read;

      assert.strictEqual(snapshot.cpuCount, 1);
      assert.strictEqual(snapshot.cpuUtilization, 1);
    }).pipe(
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          "/proc/self/status": ["Name:\tnode\nCpus_allowed_list:\t4\n"],
          // CPU 1 is offline; the server's CPU 4 is saturated, everything else is idle.
          "/proc/stat": [0, 100].map((elapsed) =>
            [0, 2, 3, 4, 5, 6, 7]
              .map((id) =>
                id === 4
                  ? `cpu${id} ${elapsed} 0 0 0 0 0 0 0`
                  : `cpu${id} 0 0 0 ${elapsed} 0 0 0 0`,
              )
              .join("\n"),
          ),
        }),
      ),
    ),
  );

  it.effect("keeps host memory when the cgroup's memory.current is unreadable", () =>
    Effect.gen(function* () {
      setup();
      const snapshot = yield* read;

      assert.strictEqual(snapshot.totalMemoryBytes, 4 * GiB);
      assert.strictEqual(snapshot.availableMemoryBytes, 2 * GiB);
    }).pipe(
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          [`${cgroup}/memory.max`]: [`${GiB}\n`],
          [`${cgroup}/memory.current`]: [""],
        }),
      ),
    ),
  );

  it.effect("keeps host values when the cgroup has no limits", () =>
    Effect.gen(function* () {
      setup(0.25);
      const snapshot = yield* read;

      assert.strictEqual(snapshot.cpuCount, 8);
      assert.closeTo(snapshot.cpuUtilization ?? Number.NaN, 0.25, 1e-9);
      assert.strictEqual(snapshot.availableMemoryBytes, 2 * GiB);
    }).pipe(Effect.provide(linuxHost(unlimitedCgroup))),
  );

  it.effect("falls back to host load when the cgroup's cpu.stat is unreadable", () =>
    Effect.gen(function* () {
      setup(0.9);
      const snapshot = yield* read;

      assert.strictEqual(snapshot.cpuCount, 2);
      assert.closeTo(snapshot.cpuUtilization ?? Number.NaN, 0.6, 1e-9);
    }).pipe(
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          [`${cgroup}/cpu.max`]: ["200000 100000\n"],
          [`${cgroup}/cpu.stat`]: [""],
        }),
      ),
    ),
  );
});

const quiet: HostResources.PressureSample = {
  memorySome: 0,
  memoryFull: 0,
  agentsMemoryFull: 0,
  memoryAvailableShare: 0.6,
  darwinMemoryLevel: null,
  cpuSome: 0,
  ioFull: 0,
  agentsIoFull: 0,
  blockBusy: null,
  loadPerCpu: null,
  cpuIdle: null,
  diskFreeBytes: 500 * GiB,
  diskTotalBytes: 1000 * GiB,
};
const unread: HostResources.PressureSample = {
  memorySome: null,
  memoryFull: null,
  agentsMemoryFull: null,
  memoryAvailableShare: null,
  darwinMemoryLevel: null,
  cpuSome: null,
  ioFull: null,
  agentsIoFull: null,
  blockBusy: null,
  loadPerCpu: null,
  cpuIdle: null,
  diskFreeBytes: null,
  diskTotalBytes: null,
};
const levels = (overrides: Partial<HostResources.PressureLevels>) => ({
  ...HostResources.CALM,
  ...overrides,
});

describe("pressure levels", () => {
  it("reads PSI averages", () => {
    const text =
      "some avg10=12.50 avg60=3.10 avg300=0.80 total=1\nfull avg10=4.00 avg60=1.00 avg300=0.10 total=1\n";
    expect(HostResources.psiAverage(text, "some", "avg10")).toBe(12.5);
    expect(HostResources.psiAverage(text, "full", "avg60")).toBe(1);
    expect(HostResources.psiAverage("", "full", "avg10")).toBeNull();
  });

  it("keeps small agents listed while rounding large ones coarsely", () => {
    expect(HostResources.roundCoarsely(27_648_000)).toBe(28 * MiB);
    expect(HostResources.roundCoarsely(3_200 * MiB + 1)).toBe(3_328 * MiB);
    expect(HostResources.roundCoarsely(0)).toBe(0);
  });

  it("keeps a listed agent's small CPU use above zero cores", () => {
    const agents = [
      { threadId: null, agent: "codex", memoryBytes: 900 * MiB, cpuCores: 3.2 },
      { threadId: null, agent: "preview-browser", memoryBytes: 400 * MiB, cpuCores: 0.2 },
    ];
    expect(HostResources.heaviestAgents(agents, "cpu").map((agent) => agent.cpuCores)).toEqual([
      3, 0.5,
    ]);
  });

  it("ranks agents by exact size, so close ones cannot push out the largest", () => {
    // All four round to 3,328 MiB; the largest comes last.
    const agents = [3_201, 3_202, 3_203, 3_204].map((size) => ({
      threadId: null,
      agent: `agent-${size}`,
      memoryBytes: size * MiB,
      cpuCores: 5_000 - size,
    }));
    expect(HostResources.heaviestAgents(agents, "memory").map((agent) => agent.agent)).toEqual([
      "agent-3204",
      "agent-3203",
      "agent-3202",
    ]);
    expect(HostResources.heaviestAgents(agents, "cpu").map((agent) => agent.agent)).toEqual([
      "agent-3201",
      "agent-3202",
      "agent-3203",
    ]);
  });

  it.each([
    { name: "a quiet host", previous: {}, sample: quiet, expected: {} },
    {
      name: "throttled agents, as in the 4 h freeze",
      previous: {},
      sample: { ...quiet, memorySome: 30, memoryFull: 3, agentsMemoryFull: 85 },
      expected: { memory: "severe" },
    },
    {
      name: "brief memory stalls",
      previous: {},
      sample: { ...quiet, memorySome: 12, memoryAvailableShare: 0.05 },
      expected: { memory: "elevated" },
    },
    {
      name: "severe memory pressure easing but not gone",
      previous: { memory: "severe" },
      sample: { ...quiet, memoryFull: 5, memoryAvailableShare: 0.05 },
      expected: { memory: "severe" },
    },
    {
      name: "severe memory pressure easing to stalls",
      previous: { memory: "severe" },
      sample: { ...quiet, memoryFull: 1, memoryAvailableShare: 0.05 },
      expected: { memory: "elevated" },
    },
    {
      name: "elevated memory pressure fading below its entry threshold",
      previous: { memory: "elevated" },
      sample: { ...quiet, memorySome: 5, memoryAvailableShare: 0.05 },
      expected: { memory: "elevated" },
    },
    {
      name: "elevated memory pressure gone",
      previous: { memory: "elevated" },
      sample: { ...quiet, memorySome: 1, memoryAvailableShare: 0.05 },
      expected: {},
    },
    {
      name: "macOS critical memory pressure",
      previous: {},
      sample: { ...unread, darwinMemoryLevel: 4 },
      expected: { memory: "severe" },
    },
    {
      name: "a busy CPU whose work rarely waits",
      previous: {},
      sample: { ...quiet, cpuSome: 10 },
      expected: {},
    },
    {
      name: "work waiting for a CPU most of the last minute",
      previous: {},
      sample: { ...quiet, cpuSome: 70 },
      expected: { cpu: "severe" },
    },
    {
      name: "a load average three times the CPUs, without PSI",
      previous: {},
      sample: { ...unread, loadPerCpu: 3.2, cpuIdle: 0.02 },
      expected: { cpu: "severe" },
    },
    {
      name: "a load average three times the CPUs while they sit mostly idle",
      previous: {},
      sample: { ...unread, loadPerCpu: 3.2, cpuIdle: 0.85 },
      expected: {},
    },
    {
      name: "an overload easing while the CPUs stay busy",
      previous: { cpu: "severe" },
      sample: { ...unread, loadPerCpu: 1.3, cpuIdle: 0.2 },
      expected: { cpu: "severe" },
    },
    {
      name: "an overload whose CPUs went mostly idle, as on macOS under memory pressure",
      previous: { cpu: "severe" },
      sample: { ...unread, loadPerCpu: 1.2, cpuIdle: 0.85 },
      expected: {},
    },
    {
      name: "storage stalling every task",
      previous: {},
      sample: { ...quiet, ioFull: 12 },
      expected: { io: "elevated" },
    },
    {
      name: "a disk under 20 GiB free",
      previous: {},
      sample: { ...quiet, diskFreeBytes: 15 * GiB },
      expected: { disk: "elevated" },
    },
    {
      name: "a disk under 5 GiB free",
      previous: {},
      sample: { ...quiet, diskFreeBytes: 4 * GiB },
      expected: { disk: "severe" },
    },
    {
      name: "a nearly full disk just back above its threshold",
      previous: { disk: "severe" },
      sample: { ...quiet, diskFreeBytes: 6 * GiB },
      expected: { disk: "severe" },
    },
    {
      name: "a small disk judged by its share free",
      previous: {},
      sample: { ...quiet, diskFreeBytes: 12 * GiB, diskTotalBytes: 100 * GiB },
      expected: { disk: "elevated" },
    },
    {
      name: "a sample where nothing could be read",
      previous: { memory: "severe", cpu: "elevated", io: "elevated", disk: "severe" },
      sample: unread,
      expected: { memory: "severe", cpu: "elevated", io: "elevated", disk: "severe" },
    },
  ] as const)("reads $name", ({ previous, sample, expected }) => {
    expect(HostResources.nextPressureLevels(levels(previous), sample)).toEqual(levels(expected));
  });

  it("does not say memory is slowing agents while only a job outside T3 stalls at its own limit", () => {
    // Host-wide `full` tracks one cgroup throttled at its own limit while the agents never wait.
    const sample = { ...quiet, memorySome: 35, memoryFull: 33, agentsMemoryFull: 0 };
    expect(HostResources.nextPressureLevels(levels({}), sample).memory).not.toBe("severe");
  });

  it("does not call the CPU overloaded while only a job outside T3 waits on its own cpu.max", () => {
    // Host CPU PSI counts tasks held back by one cgroup's quota while most cores sit idle.
    const capped = { ...quiet, cpuSome: 59.5, cpuIdle: 0.78 };
    expect(HostResources.nextPressureLevels(levels({}), capped).cpu).toBe("none");
    expect(HostResources.nextPressureLevels(levels({ cpu: "severe" }), capped).cpu).toBe("none");
  });

  it("bounds local storage stalls by block-device busy time", () => {
    const disk = (name: string, inFlight: number, ioTicks: number, timeInQueue = ioTicks * 2) =>
      `   8       0 ${name} 5 0 9 1 7 0 3 2 ${inFlight} ${ioTicks} ${timeInQueue} 0 0 0 0 0 0\n`;
    const devices = new Set(["sda", "sdb"]);
    const reading = (at: number, stats: string, kernel = "6.18.65") => ({
      at,
      devices: HostResources.blockDeviceActivity(stats, devices, kernel),
    });

    // Partitions repeat their whole device's counters; kernels before 6.10 use weighted queue time.
    expect(
      HostResources.blockDeviceActivity(
        disk("sda", 0, 500, 900) + disk("sda1", 0, 500),
        devices,
        "6.18.65",
      ),
    ).toEqual(new Map([["sda", { busyMs: 500, inFlight: false }]]));
    expect(HostResources.blockDeviceActivity(disk("sda", 0, 500, 900), devices, "6.8.0")).toEqual(
      new Map([["sda", { busyMs: 900, inFlight: false }]]),
    );
    expect(HostResources.blockDeviceActivity("", devices, "6.18.65")).toBeNull();

    // Disjoint stalls across two disks add up.
    expect(
      HostResources.blockBusyPercent([
        reading(0, disk("sda", 0, 0) + disk("sdb", 0, 0)),
        reading(30_000, disk("sda", 0, 12_000) + disk("sdb", 0, 0)),
        reading(60_000, disk("sda", 0, 12_000) + disk("sdb", 0, 12_000)),
      ]),
    ).toBe(40);

    // A hung request stays in flight while counters stall; a single transient in-flight sample does not.
    expect(
      HostResources.blockBusyPercent([
        reading(0, disk("sda", 1, 700)),
        reading(5_000, disk("sda", 1, 700)),
      ]),
    ).toBe(100);
    expect(
      HostResources.blockBusyPercent([
        reading(0, disk("sda", 0, 700)),
        reading(5_000, disk("sda", 1, 705)),
      ]),
    ).toBe(0.1);

    // Removing a device keeps the window valid; a counter reset clears the bound.
    expect(
      HostResources.blockBusyPercent([
        reading(0, disk("sda", 0, 1_000) + disk("sdb", 0, 5_000)),
        reading(10_000, disk("sda", 0, 1_000)),
      ]),
    ).toBe(0);
    expect(
      HostResources.blockBusyPercent([
        reading(0, disk("sda", 0, 1_000)),
        reading(10_000, disk("sda", 0, 500)),
      ]),
    ).toBeNull();
  });

  it("distinguishes local mounts and own AppImage from off-block-device mounts", () => {
    const local =
      "22 1 259:2 / / rw,relatime shared:1 - ext4 /dev/nvme0n1p2 rw\n" +
      "23 22 0:21 / /proc rw,nosuid shared:5 - proc proc rw\n" +
      "30 22 0:59 / /run/user/1000/doc rw shared:498 - fuse.portal portal rw,user_id=1000\n" +
      "67 22 0:109 / /tmp/.mount_T3-Code ro shared:252 - fuse.T3-Code.AppImage T3-Code.AppImage ro\n";
    expect(HostResources.mountsOffBlockDevices(local, "/tmp/.mount_T3-Code")).toBe(false);
    expect(HostResources.mountsOffBlockDevices(local)).toBe(true);
    expect(
      HostResources.mountsOffBlockDevices(
        `${local}90 22 0:60 / /mnt/nas rw shared:10 - nfs4 10.0.0.1:/export rw\n`,
        "/tmp/.mount_T3-Code",
      ),
    ).toBe(true);
    expect(HostResources.mountsOffBlockDevices("")).toBe(true);
  });

  it("finds the disks behind T3's directories", () => {
    const mountinfo =
      "22 1 252:2 / / rw,relatime shared:1 - ext4 /dev/vda2 rw\n" +
      "40 22 8:1 / /mnt/gigadisk rw shared:20 - ext4 /dev/sda1 rw\n" +
      "41 22 253:0 / /srv/t3\\040data rw shared:21 - ext4 /dev/mapper/vg-t3 rw\n" +
      "42 22 0:45 / /work rw shared:22 - btrfs /dev/nvme0n1p3 rw,subvol=/work\n";
    expect(
      HostResources.mountDevicesOf(mountinfo, [
        "/home/nyx/.t3",
        "/srv/t3 data/worktrees/",
        "/work",
      ]),
    ).toEqual([
      { device: "252:2", source: "/dev/vda2" },
      { device: "253:0", source: "/dev/mapper/vg-t3" },
      { device: "0:45", source: "/dev/nvme0n1p3" },
    ]);
    expect(HostResources.mountDevicesOf(mountinfo, ["/mnt/gigadiskette"])).toEqual([
      { device: "252:2", source: "/dev/vda2" },
    ]);

    const disks = new Set(["vda", "sda", "sdb", "nvme0n1", "md0", "dm-0", "dm-1"]);
    const slaves = new Map([
      ["md0", ["sda1", "sdb1"]],
      ["dm-0", ["nvme0n1p3"]],
      ["dm-1", ["md0"]],
    ]);
    const backing = (names: ReadonlyArray<string>) =>
      [...HostResources.backingBlockDevices(names, disks, slaves)].toSorted();
    expect(backing(["vda2"])).toEqual(["vda"]);
    expect(backing(["dm-0"])).toEqual(["nvme0n1"]);
    expect(backing(["md0"])).toEqual(["sda", "sdb"]);
    expect(backing(["dm-1", "sda1"])).toEqual(["sda", "sdb"]);
    expect(backing(["loop9"])).toEqual([]);
  });

  it("caps host I/O PSI by block-device busyness while keeping agents-slice stalls", () => {
    // Idle io_uring pollers (e.g. Ghostty) inflate host PSI while disks and agents stay idle.
    expect(
      HostResources.nextPressureLevels(levels({}), {
        ...quiet,
        ioFull: 75,
        agentsIoFull: 0,
        blockBusy: 1,
      }).io,
    ).toBe("none");
    // Real local disk overload still warns even when no agents are running.
    expect(
      HostResources.nextPressureLevels(levels({}), {
        ...quiet,
        ioFull: 50,
        agentsIoFull: null,
        blockBusy: 80,
      }).io,
    ).toBe("severe");
    // Off-block-device stalls (e.g. NFS/FUSE) affecting agents still warn while local disks are idle.
    expect(
      HostResources.nextPressureLevels(levels({}), {
        ...quiet,
        ioFull: 50,
        agentsIoFull: 40,
        blockBusy: 0,
      }).io,
    ).toBe("severe");
  });

  it("stops blaming memory once the agents recover while a job outside T3 keeps stalling", () => {
    const outside = { ...quiet, memorySome: 35, memoryFull: 33, memoryAvailableShare: 0.18 };
    let current = HostResources.nextPressureLevels(levels({}), {
      ...outside,
      agentsMemoryFull: 25,
    });
    expect(current.memory).toBe("severe");
    for (let sample = 0; sample < 3; sample++) {
      current = HostResources.nextPressureLevels(current, outside);
    }
    expect(current.memory).toBe("none");
  });
});

describe("HostResources pressure on Linux", () => {
  const scope = "/agents/owned/t3code-claude-0123abcd.scope";
  const pressured = (overrides: Record<string, ReadonlyArray<string>>) =>
    linuxHost({
      "/proc/pressure/memory": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
      "/proc/pressure/cpu": ["some avg10=90.00 avg60=75.00\nfull avg10=0.00 avg60=0.00\n"],
      "/proc/pressure/io": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
      "/sys/fs/cgroup/agents/memory.pressure": ["some avg10=0.00\nfull avg10=0.00\n"],
      [`/sys/fs/cgroup${scope}/memory.current`]: [`${900 * MiB}\n`],
      [`/sys/fs/cgroup${scope}/cpu.stat`]: ["usage_usec 0\n", "usage_usec 15000000\n"],
      ...overrides,
    }).pipe(
      Layer.provide(
        Layer.succeed(AgentScope.AgentScope, {
          ...AgentScope.AgentScope.defaultValue(),
          controlGroups: Effect.succeed({
            slice: "/agents",
            scopes: [{ path: scope, threadId: "thread-1", agent: "claude" }],
          }),
        }),
      ),
    );

  // A level CPU PSI would raise is checked against CPU time, read twice 200 ms apart at first.
  const readPressure = Effect.gen(function* () {
    const fiber = yield* Effect.forkChild((yield* HostResources.HostResources).readPressure);
    yield* TestClock.adjust("200 millis");
    return yield* Fiber.join(fiber);
  });

  it.effect("names the agents using the most CPU while work waits for one", () =>
    Effect.gen(function* () {
      setup(0.98);
      const hostResources = yield* HostResources.HostResources;
      const samples = yield* Stream.take(hostResources.pressure, 2).pipe(
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* TestClock.adjust("6 seconds");
      const [first, second] = yield* Fiber.join(samples);
      expect(first).toMatchObject({ cpu: "severe", memory: "none", disk: "none" });
      // One reading cannot tell CPU use; the next one, 15 s of CPU in 5 s, can.
      expect(first?.heaviestAgents).toEqual([]);
      expect(second?.heaviestAgents).toEqual([
        { threadId: "thread-1", agent: "claude", memoryBytes: 960 * MiB, cpuCores: 3 },
      ]);
    }).pipe(Effect.provide(pressured({}))),
  );

  it.effect("stamps when each severe episode began, so a new one is told apart", () =>
    Effect.gen(function* () {
      setup(0.98);
      const starts: Array<number | undefined> = [];
      for (let sample = 0; sample < 4; sample++) {
        yield* TestClock.adjust("5 seconds");
        starts.push((yield* readPressure).severeSince?.cpu);
      }
      expect(starts).toEqual([5_200, 5_200, undefined, 20_800]);
    }).pipe(
      Effect.provide(
        pressured({
          "/proc/pressure/cpu": [
            "some avg10=90.00 avg60=75.00\nfull avg10=0.00 avg60=0.00\n",
            "some avg10=90.00 avg60=75.00\nfull avg10=0.00 avg60=0.00\n",
            "some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n",
            "some avg10=90.00 avg60=75.00\nfull avg10=0.00 avg60=0.00\n",
          ],
        }),
      ),
    ),
  );

  it.effect("starts a new episode after a gap nobody sampled", () =>
    Effect.gen(function* () {
      setup(0.98);
      yield* TestClock.adjust("5 seconds");
      const first = (yield* readPressure).severeSince?.cpu;
      yield* TestClock.adjust("1 minute");
      const afterGap = (yield* readPressure).severeSince?.cpu;
      expect([first, afterGap]).toEqual([5_200, 65_400]);
    }).pipe(Effect.provide(pressured({}))),
  );

  it.effect("ignores CPU pressure from a cgroup outside T3 while the CPUs sit mostly idle", () =>
    Effect.gen(function* () {
      setup(0.25);
      expect((yield* readPressure).cpu).toBe("none");
      yield* TestClock.adjust("5 seconds");
      expect((yield* readPressure).cpu).toBe("none");
    }).pipe(Effect.provide(pressured(unlimitedCgroup))),
  );

  // A 2-CPU limit on an 8-CPU host: /proc/stat is the host's and stays mostly idle.
  it.effect.each([
    { capped: "the server's own cgroup", at: cgroup },
    { capped: "a cgroup above the server's unlimited one", at: "/sys/fs/cgroup/t3.slice" },
  ])("keeps the CPU warning while $capped is the one at its cpu.max", ({ at }) =>
    Effect.gen(function* () {
      setup(0.25);
      expect((yield* readPressure).cpu).toBe("severe");
      yield* TestClock.adjust("5 seconds");
      expect((yield* readPressure).cpu).toBe("severe");
    }).pipe(
      Effect.provide(
        pressured({
          ...unlimitedCgroup,
          [`${at}/cpu.max`]: ["200000 100000\n"],
          // Both CPUs of quota used: 0.4 s in the first 200 ms, 10 s in the next 5 s.
          [`${at}/cpu.stat`]: ["usage_usec 0\n", "usage_usec 400000\n", "usage_usec 10400000\n"],
        }),
      ),
    ),
  );

  it.effect("reports a nearly full disk with its free space", () =>
    Effect.gen(function* () {
      setup();
      host.disk = { bavail: 3 * 1024 * 1024 * 2, blocks: 1024 * 1024 * 1024, bsize: 512 };
      const pressure = yield* (yield* HostResources.HostResources).readPressure;
      expect(pressure).toMatchObject({ disk: "severe", diskFreeBytes: 3 * GiB });
    }).pipe(
      Effect.provide(
        pressured({
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
        }),
      ),
    ),
  );

  it.effect("warns about a small volume that is nearly full beside a large roomy one", () =>
    Effect.gen(function* () {
      setup();
      // 1 GiB of 10 GiB is only elevated; 2 GiB of 1 TiB is severe.
      host.disk = { bavail: 2 * 1024 * 1024, blocks: 20 * 1024 * 1024, bsize: 512 };
      host.worktreesDisk = { bavail: 4 * 1024 * 1024, blocks: 2048 * 1024 * 1024, bsize: 512 };
      const pressure = yield* (yield* HostResources.HostResources).readPressure;
      expect(pressure).toMatchObject({ disk: "severe", diskFreeBytes: 2 * GiB });
    }).pipe(
      Effect.provide(
        pressured({
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
        }),
      ),
    ),
  );

  it.effect("keeps one statfs in flight per directory while a mount hangs", () =>
    Effect.gen(function* () {
      setup();
      host.hangStatfs = true;
      const hostResources = yield* HostResources.HostResources;
      for (let sample = 0; sample < 3; sample++) {
        const fiber = yield* Effect.forkChild(hostResources.readPressure);
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(fiber);
      }
      // The data and worktree directories, once each.
      expect(host.statfsCalls).toBe(2);
    }).pipe(
      Effect.provide(
        pressured({
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
        }),
      ),
    ),
  );

  it.effect("keeps agent-slice memory pressure while host memory PSI is unreadable", () =>
    Effect.gen(function* () {
      setup();
      const hostResources = yield* HostResources.HostResources;
      let pressure = yield* hostResources.readPressure;
      for (let sample = 0; sample < 7; sample++) pressure = yield* hostResources.readPressure;
      expect(pressure.memory).toBe("severe");
    }).pipe(
      Effect.provide(
        pressured({
          "/proc/pressure/memory": [""],
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/sys/fs/cgroup/agents/memory.pressure": ["some avg10=90.00\nfull avg10=85.00\n"],
        }),
      ),
    ),
  );

  it.effect("does not warn of I/O overload while disks are idle and agents are calm", () =>
    Effect.gen(function* () {
      setup();
      expect((yield* readPressure).io).toBe("none");
      yield* TestClock.adjust("5 seconds");
      expect((yield* (yield* HostResources.HostResources).readPressure).io).toBe("none");
    }).pipe(
      Effect.provide(
        pressured({
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/proc/pressure/io": ["some avg10=80.00 avg60=70.00\nfull avg10=75.00 avg60=70.00\n"],
          "/sys/fs/cgroup/agents/io.pressure": [
            "some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n",
          ],
          "/sys/block/nvme0n1": [""],
          "/proc/diskstats": [
            " 259 0 nvme0n1 10 0 20 1 5 0 10 1 0 500 500 0 0 0 0 0 0\n",
            " 259 0 nvme0n1 10 0 20 1 5 0 10 1 0 500 500 0 0 0 0 0 0\n",
            " 259 0 nvme0n1 12 0 24 2 6 0 12 2 0 510 512 0 0 0 0 0 0\n",
          ],
        }),
      ),
    ),
  );

  it.effect.each([
    {
      cause: "local disks are busy",
      agentsIo: "some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n",
      diskstats: [
        " 259 0 nvme0n1 10 0 20 1 5 0 10 1 0 500 500 0 0 0 0 0 0\n",
        " 259 0 nvme0n1 90 0 800 180 40 0 400 180 0 690 900 0 0 0 0 0 0\n",
      ],
    },
    {
      cause: "the agents slice stalls while local disks stay idle",
      agentsIo: "some avg10=60.00 avg60=50.00\nfull avg10=55.00 avg60=45.00\n",
      diskstats: [
        " 259 0 nvme0n1 10 0 20 1 5 0 10 1 0 500 500 0 0 0 0 0 0\n",
        " 259 0 nvme0n1 10 0 20 1 5 0 10 1 0 500 500 0 0 0 0 0 0\n",
      ],
    },
  ])("warns of I/O overload when $cause", ({ agentsIo, diskstats }) =>
    Effect.gen(function* () {
      setup();
      expect((yield* readPressure).io).toBe("severe");
    }).pipe(
      Effect.provide(
        pressured({
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/proc/pressure/io": ["some avg10=80.00 avg60=70.00\nfull avg10=75.00 avg60=70.00\n"],
          "/sys/fs/cgroup/agents/io.pressure": [agentsIo],
          "/sys/block/nvme0n1": [""],
          "/proc/diskstats": diskstats,
        }),
      ),
    ),
  );

  // T3's data sits on vda2; sda1 is a disk only other services use.
  it.effect.each([
    { disk: "a disk T3 does not use", busy: "sda", expected: "none" },
    { disk: "the disk under T3's data", busy: "vda", expected: "severe" },
  ])("with agents calm, grades host I/O stalls on $disk as $expected", ({ busy, expected }) =>
    Effect.gen(function* () {
      setup();
      expect((yield* readPressure).io).toBe(expected);
    }).pipe(
      Effect.provide(
        pressured({
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/proc/pressure/io": ["some avg10=70.00 avg60=65.00\nfull avg10=62.00 avg60=60.00\n"],
          "/sys/fs/cgroup/agents/io.pressure": [
            "some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n",
          ],
          "/proc/self/mountinfo": [
            "22 1 252:2 / / rw,relatime shared:1 - ext4 /dev/vda2 rw\n" +
              "40 22 8:1 / /mnt/gigadisk rw,relatime shared:20 - ext4 /dev/sda1 rw\n",
          ],
          "/sys/dev/block/252:2/uevent": ["MAJOR=252\nMINOR=2\nDEVNAME=vda2\nDEVTYPE=partition\n"],
          "/sys/block/vda": [""],
          "/sys/block/sda": [""],
          "/proc/diskstats": [
            " 252 0 vda 10 0 20 1 5 0 10 1 0 500 500 0 0 0 0 0 0\n" +
              "   8 0 sda 10 0 20 1 5 0 10 1 0 500 500 0 0 0 0 0 0\n",
            ` 252 0 vda 10 0 20 1 5 0 10 1 0 ${busy === "vda" ? "690 900" : "500 500"} 0 0 0 0 0 0\n` +
              `   8 0 sda 10 0 20 1 5 0 10 1 0 ${busy === "sda" ? "690 900" : "500 500"} 0 0 0 0 0 0\n`,
          ],
        }),
      ),
    ),
  );

  it.effect(
    "reads I/O pressure from the container's own root cgroup before /proc/pressure/io",
    () =>
      Effect.gen(function* () {
        setup();
        const pressure = yield* (yield* HostResources.HostResources).readPressure;
        expect(pressure.io).toBe("none");
      }).pipe(
        Effect.provide(
          pressured({
            "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
            "/proc/pressure/io": ["some avg10=60.00 avg60=55.00\nfull avg10=60.00 avg60=55.00\n"],
            "/sys/fs/cgroup/io.pressure": [
              "some avg10=5.00 avg60=4.50\nfull avg10=4.00 avg60=4.50\n",
            ],
          }),
        ),
      ),
  );

  it.effect.each([
    {
      name: "suppresses idle-disk false positives on local mounts without io.max",
      files: {
        "/proc/self/mountinfo": ["22 1 259:2 / / rw,relatime shared:1 - ext4 /dev/nvme0n1p2 rw\n"],
      },
      expected: "none",
    },
    {
      name: "keeps I/O warnings when an off-block-device mount is present",
      files: {
        "/proc/self/mountinfo": [
          "22 1 259:2 / / rw,relatime shared:1 - ext4 /dev/nvme0n1p2 rw\n" +
            "90 22 0:60 / /mnt/nas rw shared:10 - nfs4 10.0.0.1:/export rw\n",
        ],
      },
      expected: "severe",
    },
    {
      name: "keeps I/O warnings when an ancestor cgroup sets io.max",
      files: {
        "/proc/self/mountinfo": ["22 1 259:2 / / rw,relatime shared:1 - ext4 /dev/nvme0n1p2 rw\n"],
        "/sys/fs/cgroup/t3.slice/io.max": ["259:0 rbps=1048576 wbps=max riops=max wiops=max\n"],
      },
      expected: "severe",
    },
  ])("without agent scopes, $name", ({ files, expected }) =>
    Effect.gen(function* () {
      setup();
      expect((yield* readPressure).io).toBe(expected);
    }).pipe(
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          "/proc/pressure/memory": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/proc/pressure/io": ["some avg10=80.00 avg60=70.00\nfull avg10=75.00 avg60=70.00\n"],
          "/sys/block/nvme0n1": [""],
          "/proc/diskstats": [
            " 259 0 nvme0n1 10 0 20 1 5 0 10 1 0 500 500 0 0 0 0 0 0\n",
            " 259 0 nvme0n1 10 0 20 1 5 0 10 1 0 500 500 0 0 0 0 0 0\n",
          ],
          ...files,
        }),
      ),
    ),
  );
});

const answersOnce = (level: number) => {
  let answered = false;
  return Effect.sync(() => {
    if (answered) return null;
    answered = true;
    return level;
  });
};

const layerDarwin = (memoryPressureLevel: Effect.Effect<number | null>) =>
  HostResources.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        NativeTelemetryClient.layerTest({ memoryPressureLevel }),
        Layer.succeed(HostProcess.Platform, "darwin"),
        FileSystem.layerNoop({}),
        layerConfig,
        // Under pressure a new process may never start, so sampling must not spawn one.
        Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.die("sampling spawned a process")),
        ),
      ),
    ),
  );

describe("HostResources pressure on macOS", () => {
  it.effect("reads the level from the running sidecar instead of spawning sysctl", () =>
    Effect.gen(function* () {
      setup();
      const hostResources = yield* HostResources.HostResources;
      const [first] = yield* Stream.take(hostResources.pressure, 1).pipe(Stream.runCollect);
      expect(first?.memory).toBe("severe");
      const later = yield* Stream.take(hostResources.pressure, 2).pipe(
        Stream.runCollect,
        Effect.forkScoped,
      );
      // The sidecar stops answering: the warning must not outlive the pressure.
      yield* TestClock.adjust("30 seconds");
      expect((yield* Fiber.join(later)).map((pressure) => pressure.memory)).toEqual([
        "severe",
        "none",
      ]);
    }).pipe(Effect.provide(layerDarwin(answersOnce(4)))),
  );

  it.effect("reads a high load average as overload only while the CPUs are busy", () =>
    Effect.gen(function* () {
      setup(0.15);
      host.load = 32;
      const hostResources = yield* HostResources.HostResources;
      yield* hostResources.readPressure;
      expect((yield* hostResources.readPressure).cpu).toBe("none");
      host.busy = 0.98;
      yield* hostResources.readPressure;
      expect((yield* hostResources.readPressure).cpu).toBe("severe");
    }).pipe(Effect.provide(layerDarwin(Effect.succeed(1)))),
  );
});
