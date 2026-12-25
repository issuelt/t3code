# Home

Home is an agent that works across all of your projects and every machine you
have linked. Ask it to start threads, check on them, answer their questions,
approve their requests, rename, settle, snooze or archive them.

## Start Home

Home runs on a T3 Code server: the one the desktop app starts, or one you run
with `t3 serve`. Open **Settings → Home**, choose a model and turn it on. Home
then sits at the top of the sidebar. Open it from there, from the command
palette, or with its keyboard shortcut.

Home keeps working while no app is open, as long as its server runs. On macOS
the desktop app's server keeps running after you close its window, until you
quit the app.

On mobile, connect to the environment that runs Home, then select **Home** in
the thread list or sidebar. This opens the same conversation. If several
connected environments have Home enabled, each shortcut names its environment.

Home always runs in full access. It can approve requests in your other threads,
so choose a model you trust with that.

## What Home does on its own

- Threads Home starts are normal threads in your sidebar. You can open and steer
  them yourself.
- Home links every thread it mentions. Click a link to open that thread, on any
  of your machines.
- Home handles failures, questions and approvals from threads it starts. It asks
  you when it needs your help. Routine updates and successful finishes stay out
  of your chat by default.
- To get a completion message, ask Home to watch the thread and tell you when
  it finishes.
- On web and desktop, open **Activity** at the top of Home to see background
  updates. Reading them there does not send them to Home.
- Home leaves the threads you started alone. Ask it to watch a thread, or every
  thread, when you want it to step in.
- Home cannot delete threads or projects.

## Fleet board

The Fleet board lists every thread Home started that is not settled or
archived, on every machine this app is connected to, grouped by the job Home
named when it started the thread. Each row shows the thread's status, model and
machine, the last line of its latest reply, and its open pull requests. Click a
row to open the thread.

Open it from Fleet in the sidebar footer, "Open fleet board" in the command
palette, or Mod+Shift+9. These appear once Home has started a thread. Threads
from a machine that is not connected right now are marked Offline and keep
their last known reply. A thread leaves the board when you settle or archive it,
or when auto-settle settles it (Settings → Threads → Auto-settle).

## Other machines

Home reaches another machine through a link from the machine Home runs on
([link another environment](remote-access.md#link-another-environment), a Labs beta). Turn on **Settings →
Labs → Linked environments** on both machines and link the other machine from
the one running Home. Home can also ask you to link a machine it needs.

Link with **Full access** to let Home act there as it does on its own machine:
answer questions, approve requests, and change any thread or project. Through a
narrower link Home works like any other agent, within what the link allows.
When a thread there answers a message from Home, a routine reply is saved in
Activity, as it is on Home's own machine. Failures, questions, and answers Home
asked to hear come back into Home's thread.

Update your linked machines before the one Home runs on, so Home hears every
result they report.

On another machine, Home can also search threads, clone a repository, and
register or update a project.

## Instructions and fresh starts

**Settings → Home → Instructions** opens Home's `AGENTS.md`. Add standing
instructions below T3 Code's section. Home can also keep notes in its folder.

Home routinely rolls into a fresh session instead of running idle compaction.
When a turn starts after an hour idle or once the conversation fills about half
of the model's context — and no background work or session command (`/compact`,
`/goal`) is pending — Home continues in a fresh session that carries its recent
messages, and can read the rest of its thread when it needs to.

**Start fresh** gives Home a new thread with the same model. The old thread
stays in your history, and its notes and instructions carry over.

Turning Home off stops it from acting. Its thread stays in your history.
