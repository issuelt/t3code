# Home

Home is one agent thread per server that acts with the user's reach across every
project here and every linked environment. User guide: [Home](../user/home.md).

## Where it runs and who may act

- Home runs on any server, the hub: the desktop app's own, or `t3 serve`. It
  needs no client connected, so it keeps working headless and with every window
  closed.
- Its state lives in `ServerSettings.home` so every client gets it with the
  settings stream. Clients cannot patch it: the WebSocket settings update drops
  `home`, and only the Home RPCs and Home's own tools write it.
- The grant is "this thread is `home.threadId`", read on every MCP call in
  `mcp/homeRouting.ts`. Turning Home off or starting fresh revokes the old
  thread's reach at once, then holds its queue (`queue.hold`, under the
  orchestrator's thread lock) and interrupts its active run. Fleet operations
  check the grant again right before they act. No credential carries it.
- Home threads are always full-access. The MCP mode check stops a caller from
  acting on a thread broader than itself, and approvals need the widest mode.
  Every change Home makes is checked with `readHomeChangeCaller` where it acts:
  a live Home run in full-access/default mode here, and Home's modes as its
  link carries them elsewhere. A user who switches Home to plan mode makes it
  read-only everywhere.
- Home never launches into its own folder. That folder's AGENTS.md tells the
  agent it is Home, so Home must name a project or pass `scratch:true`.
- Home thread ids start with `home:` so any client can label Home's messages
  without knowing which environment sent them.

## Optional failover between two servers

A standalone Home needs only its local database and settings. The optional
[failover service](../../apps/server/src/home/HomeFailover.ts) uses the backup
as the sole witness. Two computers suffice for takeover in one direction.
The primary must reach the backup to dispatch. If the backup goes down,
dispatch pauses even if the primary is healthy.

The primary offers a specific Home over a full-access peer link. The backup
must have Home off. Its operator accepts the offer for that thread and
authenticated peer session and chooses a local model. The primary then
confirms the pairing before sending a checkpoint. Worker preferences never
authorize a backup. Each server needs its own provider access and worker links.
Remote workers must be enabled on both hosts. A replaced link needs a new grant.

The worker identifies the sender by server as well as thread. After promotion,
the same request could start a second job. Standalone Home records stable
request IDs locally before dispatch. Retries on that server can still return
the original result. Each new backup receives those IDs and earlier reservations
with the first checkpoint. If the backup cannot store them, pairing stops.
Servers cannot recover IDs that older versions never recorded.

The [witness](../../apps/server/src/home/HomeWitness.ts) reserves each command
before dispatch. The primary records its intent before it asks for a reservation.
It marks the command as potentially issued before calling the destination.
If the first reply goes missing, the primary can cancel only its own unissued
reservation. A new checkpoint prevents a delayed request from reserving it
again. When the primary has recorded an outcome, it can resend the confirmation
without repeating the command. A definite refusal before a captain task or
private message leaves the request ID available. Uncertain delivery keeps it
reserved.

If Home pauses with no confirmed outcome, reconnect the original servers with
their current databases and the same peer link. Keep both online so the primary
can reconcile its record with the witness. Do not replace the link, roll back
a database or clear a reservation. On the destination server, open the worker
thread and check the run history and pending approvals. A missing result does
not prove the command failed. Do not resend the job or repeat the decision,
even with a new ID. Other threads and existing worker jobs remain available.
If neither server can prove the outcome or rule out dispatch, Home stays
paused. There is no forced takeover.

After contact stops between commands, the backup records the change of owner
before importing the last confirmed checkpoint. The import keeps the Home
thread ID and conversation text. The next turn uses the backup's provider.
Attachments, workspace files, native approvals, provider sessions and
credentials stay on their original machines. Treat the conversation and
Activity as private because they can contain sensitive text. Changes since
the last checkpoint can be lost. A checkpoint must fit the server's API
request size limit. An oversized checkpoint pauses replication and dispatch.
Jobs stay on their workers. Home follows
existing requests and watches without launching the jobs again. Private
captain history still belongs to its original environment and thread pair.

A reconnect before takeover lets the primary publish its latest checkpoint.
After takeover the original server retires its Home when it reconnects.
Continue on the backup. There is no automatic return to the original server.
Before planned maintenance, disarm on the primary while both servers can
communicate. A backup still waiting for its first checkpoint can cancel
locally. The backup remembers the pending pairing before it acknowledges
setup. A cancellation then rejects delayed checkpoints even after a restart.
Disarm before archiving or deleting a paired Home. A pending confirmation
still needs the original conversation. After takeover, the promoted backup
can continue as standalone Home.

## Sessions roll instead of compacting

Home is one thread that lives for weeks, so routine idle and pre-send compaction skip it in favor
of rolling into a fresh session. When its next turn starts after at least an hour idle, or with its
native context half full or past Claude's auto-compact threshold (whichever is lower),
`ProviderTurnStartService` skips the resume and takes the fresh-session recovery path: a new native
session seeded with the thread's newest items (`orchestration-v2/homeSessionRoll.ts`). The roll
waits while the old session still runs background work, defers for commands that operate on the
current native session (`/compact`, `/goal`), and leaves steering an active turn unaffected. The
1-hour idle boundary matches Claude's subscription prompt cache TTL and ensures providers without
context-usage telemetry still roll. Server idle compaction, the client "Compact on return" chip,
Claude's compact-on-resume prompt, and Claude Code's own `idleCompaction` setting all skip Home
(manual `/compact` remains available against the current session).

Each roll writes its handoff and transfer under ids derived from the provider thread, so the next
roll replaces them, and records a lightweight `handoff` turn item without `summary` (rendered as a
"New session" divider). Allocating fresh handoff ids or copying the 64 KB seed text onto every
divider would bloat the stored projection and client snapshots on a thread that rolls for weeks.

The seed is the only memory the new session has, so Home's handoffs get the full 64 KB history cap
instead of the 16 KB default (`handoffByteCapForThread`), and the seed's header tells Home to read
its own thread with `t3_thread_read`, which defaults to the caller's thread. Reports, watch reports
and coordination results are keyed by thread, not native session, so they reach the new session
unchanged.

## Reaching other environments

Home reaches another environment the way any agent does: its tool call names an
`environmentId` and goes over that environment's peer link
([05_remote.md](05_remote.md#peer-links)). No client relays it, so Home works
with no window open, and only linked environments are in reach.

The other environment answers Home as Home, with the user's reach there through
`FleetService` (`mcp/homeRouting.ts`), when the call comes over a link paired
with full access and names a Home thread as its sender (`T3-Sender-Thread`).
That is no wider than the link already is: a full-access link runs as that
environment's user. The sender is only a claim the linking side makes, so that
side sends a Home thread only for its current Home (`PeerForwarding`); a thread a
fresh start replaced cannot act elsewhere at all. Over a narrower link Home is an
ordinary linked agent, fenced by the link's origin.

A link reaches only one way, so the environment that ran Home's request cannot
hand the answer back. The hub records the request and its run id, waits on that
run over the link, and delivers its last reply to Home (`home/HomeRemoteRequests.ts`).
The record survives a restart. A busy thread queues a linked Home request for
its own turn even in steer mode. Otherwise the active turn could finish without
reading the request and Home would take its reply as the answer. The other
environment labels the message with Home's link and records no request of its own.

An ordinary agent send to Home is saved in Activity without waking Home. A
structured `homeSignal` identifies a blocker, a user decision or a requested
result. A local agent can answer a request with `replyToMessageId`. Across
a one-way link the hub follows the source run instead. On failure the result
identifies the failed worker even if it already wrote progress. A run that
answers several requests from one thread returns one result for the latest
request (`orchestration-v2/CoordinationDelivery.ts`).

Three kinds of message reach Home from a chief, each with its own id, and none of
them ever suppresses another: a signal, a direct reply (`replyToMessageId`) and a
run's end. Letting one stand in for another lost questions, so an extra wake is the
accepted price. Every distinct signal wakes Home. A run's end wakes Home when the
run failed or was cut short. Otherwise it, like a direct reply, is saved in Activity
as an ordinary send is, unless it asks anything, its thread has an open question or
approval, the hub could not read it whole, or Home wants it: an explicit watch on
the thread, or a `t3_thread_wait` or structured output for one of the requests it
answers (`coordination_requests.awaited`). An answer the hub could not read at all
is read again, never taken as routine, and Home hears once that access was refused. A watch added in the turn that sent the
request releases replies that were saved first, since a new watch ignores history.

Both peers need the Home activity protocol introduced in the fork at
`aa4d72cef0` for quiet sends and structured signals. Older senders cannot
decode a `recorded` receipt and older receivers discard the signal field.
There is no automatic downgrade.

A report that arrives while Home's turn is active but cannot take a steer yet (still
starting, or compacting) is held as a queued run. `home/HomeDeliveryReactor.ts` steers it
in once the turn's provider turn runs; if the turn ends first, it starts the next turn.
Clients keep these runs out of the composer's queue (`isHomeDeliveredMessage`), so a
report never offers Edit, Steer, or Send now, and never renders as the user's bubble.

## Watches

Home is woken by watched thread changes, not by polling. Watches live in
`ServerSettings.home`. Threads Home launches are watched automatically with
reason `launched`.

The hub evaluates watches itself (`home/HomeWatcher.ts`, diffing in
`home/homeWatch.ts`). Its own threads are read again when their events say they
may have changed. A linked environment cannot tell the hub, so while Home
watches anything there the hub reads its thread list every 15 seconds over the
link, and lists a waiting thread's requests to tell a question from an
approval. An environment that does not answer keeps the state last seen.
`HomeService.report` drops unwatched events and routine coordination
completions, unless the thread has an explicit watch: here the run is checked,
and there a completion is routine when it is the run a followed request
started or a restart there continued it as. A restart gives the run a new id, so
until the follower hears of it the hub asks there. It ends watches on settle or
archive and sends one message into Home's thread with `mode: "auto"`, which
steers an active turn or queues behind it.

When Home has nothing to say it answers `<!-- quiet -->`, because Claude Code
refuses an empty final message. Such an answer is stored as sent and counts as no
answer wherever it would show (`@t3tools/shared/silentAnswer`). The server marks
the run `latestRunQuiet`, which unread marks and every notification already obey.
Settlement reads a narrower value: a silent scheduled check settles its thread at
once, and a thread someone works in must not.

Two traps in the watch diff. A settled or archived thread leaves the list the
hub reads, so a watched thread missing from it counts as ended; a list that
could not be read proves nothing. And watching everything may already hold a
silent baseline for a thread when its launch watch arrives, so a launch watch
added while the hub runs compares the thread with an empty state the first time
it sees it.

Every thread Home launches gets an id with the `home-launched:` prefix from the
environment it runs in. Here the hub saves the launch watch before the launch
starts; elsewhere it saves it once the launch returns the id. While Home is on,
clients skip notifications for prefixed threads. The prefix travels with the
thread, so this does not depend on settings reaching the client before the
thread does; separate streams give no such order.
