import { useState } from "react";
import { T, useGT, useMessages } from "gt-react";
import { type Captain } from "@t3tools/contracts/home";
import { type EnvironmentId, type ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { CheckIcon } from "lucide-react";
import { useQuietThreadShells } from "~/state/entities";
import { setCaptain } from "~/state/captains";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatEnvironmentQueryError } from "~/state/query";
import { Button } from "../ui/button";
import { DialogHeader, DialogPanel, DialogTitle, DialogFooter } from "../ui/dialog";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { Select, SelectTrigger, SelectPopup, SelectItem, SelectValue } from "../ui/select";
import { canBeCaptain } from "./captain.logic";
import { CaptainPortrait, colors } from "./CaptainPortrait";

export function CaptainEditor({
  environmentId,
  captain,
  homeAppearance = false,
  captains,
  activeId,
  projectId,
  onCancel,
  onSaved,
}: {
  environmentId: EnvironmentId;
  captain: Captain | undefined;
  homeAppearance?: boolean;
  captains: readonly Captain[];
  projectId: ProjectId | undefined;
  activeId: ThreadId | undefined;
  onCancel: () => void;
  onSaved: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const save = useAtomCommand(setCaptain, { reportFailure: false });
  const candidates = useQuietThreadShells().filter(
    (t) =>
      t.environmentId === environmentId &&
      (projectId === undefined || t.projectId === projectId) &&
      canBeCaptain(t) &&
      !captains.some((c) => c.threadId === t.id),
  );
  const [threadId, setThreadId] = useState(
    captain?.threadId ?? candidates.find((t) => t.id === activeId)?.id ?? candidates[0]?.id,
  );
  const [name, setName] = useState(captain?.name ?? "");
  const [job, setJob] = useState(captain?.job ?? "");
  const [shape, setShape] = useState(captain?.shape ?? "bloom");
  const [face, setFace] = useState(captain?.face ?? "smile");
  const [color, setColor] = useState(captain?.color ?? colors[0]!);
  const [pinned, setPinned] = useState(captain?.pinned ?? false);
  const canPin =
    !homeAppearance &&
    captain?.role !== "technical" &&
    (projectId !== undefined || captain?.role !== undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const submit = async () => {
    if (!threadId || busy || (!captain && !candidates.some((t) => t.id === threadId))) return;
    setBusy(true);
    const result = await save({
      environmentId,
      input: {
        threadId,
        ...(canPin && !removing ? { pinned } : {}),
        ...(homeAppearance ? { homeAppearance: true as const } : {}),
        captain: removing ? null : { name: name.trim(), job: job.trim(), shape, face, color },
      },
    });
    if (result._tag === "Success") {
      onSaved();
      return;
    }
    setBusy(false);
    setError(formatEnvironmentQueryError(result.cause, resolve));
  };
  const shapes = {
    disk: gt`Circle`,
    squircle: gt`Square`,
    arch: gt`Arch`,
    spark: gt`Star`,
    bloom: gt`Flower`,
    droplet: gt`Drop`,
  };
  const faces = { smile: gt`Smile`, pixel: gt`Pixel`, glasses: gt`Glasses`, wink: gt`Wink` };
  const swatch =
    "group grid size-9 pointer-coarse:size-11 place-items-center rounded-xl hover:bg-accent focus-visible:ring-inset focus-visible:ring-2 focus-visible:ring-ring aria-pressed:bg-accent aria-pressed:ring-inset aria-pressed:ring-1 aria-pressed:ring-foreground/40";
  return (
    <>
      <DialogHeader>
        <DialogTitle>
          {homeAppearance
            ? gt`Edit Home`
            : removing
              ? gt`Remove captain?`
              : captain
                ? gt`Edit captain`
                : gt`New captain`}
        </DialogTitle>
      </DialogHeader>
      <DialogPanel>
        {removing ? (
          <p>
            <T>The thread and its crew stay in place. Home can no longer contact this captain.</T>
          </p>
        ) : !captain && !candidates.length ? (
          <p>
            <T>Start a thread on this machine first.</T>
          </p>
        ) : (
          <>
            <div className="flex items-center gap-4">
              <CaptainPortrait size={76} color={color} shape={shape} face={face} status="idle" />
              <div className="grid min-w-0 flex-1 gap-2">
                <label className="grid gap-1 text-xs text-muted-foreground">
                  <T>Name</T>
                  <Input
                    value={name}
                    maxLength={80}
                    onChange={(e) => setName(e.currentTarget.value)}
                  />
                </label>
                {!captain && (
                  <Select
                    value={threadId ?? null}
                    items={candidates.map((t) => ({ value: t.id, label: t.title }))}
                    onValueChange={(id) => {
                      if (id) setThreadId(id);
                    }}
                  >
                    <SelectTrigger aria-label={gt`Thread`}>
                      <span className="truncate">
                        <SelectValue />
                      </span>
                    </SelectTrigger>
                    <SelectPopup>
                      {candidates.map((t) => (
                        <SelectItem value={t.id} key={t.id}>
                          {t.title}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                )}
              </div>
            </div>
            {!homeAppearance && (
              <label className="grid gap-1 text-xs text-muted-foreground">
                <T>Job</T>
                <Textarea
                  rows={2}
                  value={job}
                  maxLength={4000}
                  onChange={(e) => setJob(e.currentTarget.value)}
                />
              </label>
            )}
            {canPin && (
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={pinned}
                  onChange={(e) => setPinned(e.currentTarget.checked)}
                />
                <T>Pin beside Home</T>
              </label>
            )}
            <fieldset>
              <legend className="mb-1 text-xs text-muted-foreground">
                <T>Shape</T>
              </legend>
              <div className="flex flex-wrap gap-1.5">
                {Object.entries(shapes).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    className={swatch}
                    aria-label={label}
                    aria-pressed={shape === id}
                    onClick={() => setShape(id)}
                  >
                    <CaptainPortrait shape={id} color={color} face={face} status="idle" size={29} />
                  </button>
                ))}
              </div>
            </fieldset>
            <fieldset>
              <legend className="mb-1 text-xs text-muted-foreground">
                <T>Color</T>
              </legend>
              <div className="flex flex-wrap gap-2">
                {colors.map((c) => (
                  <button
                    type="button"
                    className="grid size-6 pointer-coarse:size-10 place-items-center rounded-full text-black -outline-offset-2 hover:outline-1 focus-visible:outline-2"
                    key={c}
                    aria-label={c}
                    aria-pressed={c === color}
                    style={{ backgroundColor: c }}
                    onClick={() => setColor(c)}
                  >
                    {c === color && <CheckIcon className="size-4" />}
                  </button>
                ))}
              </div>
            </fieldset>
            <fieldset>
              <legend className="mb-1 text-xs text-muted-foreground">
                <T>Face</T>
              </legend>
              <div className="flex flex-wrap gap-1.5">
                {Object.entries(faces).map(([id, label]) => (
                  <button
                    type="button"
                    className={swatch}
                    key={id}
                    aria-label={label}
                    aria-pressed={face === id}
                    onClick={() => setFace(id)}
                  >
                    <CaptainPortrait
                      shape={shape}
                      color={color}
                      face={id}
                      status="idle"
                      size={30}
                    />
                  </button>
                ))}
              </div>
            </fieldset>
          </>
        )}
        {error && (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        )}
      </DialogPanel>
      <DialogFooter>
        {captain &&
          (!captain.role || captain.role === "specialist") &&
          !homeAppearance &&
          !removing && (
            <Button
              variant="ghost-destructive"
              disabled={busy}
              onClick={() => {
                setError(null);
                setRemoving(true);
              }}
            >
              <T>Remove captain</T>
            </Button>
          )}
        <div className="flex-1" />
        <Button
          variant="ghost"
          disabled={busy}
          onClick={() => (removing ? setRemoving(false) : onCancel())}
        >
          <T>Cancel</T>
        </Button>
        <Button
          variant={removing ? "destructive" : "default"}
          disabled={busy || !threadId || (!removing && (!name.trim() || !job.trim()))}
          onClick={() => void submit()}
        >
          {removing ? gt`Remove` : gt`Save`}
        </Button>
      </DialogFooter>
    </>
  );
}
