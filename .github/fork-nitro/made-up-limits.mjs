// Preloaded into the fixture server: answers a CLIProxyAPI hub at a made-up address with two
// made-up accounts, so the usage widget has limits to show without a real subscription.
const HUB = "https://limits.fixture.invalid/v0/management/";
const realFetch = globalThis.fetch;
const inHours = (hours) => Math.floor(Date.now() / 1000) + hours * 3600;
const limits = {
  "codex-fixture": [28, 64],
  "codex-spare": [93, 15],
};

globalThis.fetch = async (input, init) => {
  const request = input instanceof Request ? input : new Request(input, init);
  if (!request.url.startsWith(HUB)) return realFetch(input, init);
  if (request.url.endsWith("/auth-files")) {
    return Response.json({
      files: Object.keys(limits).map((id) => ({
        id: `${id}.json`,
        auth_index: id,
        provider: "codex",
        email: `${id}@example.com`,
        id_token: { chatgpt_account_id: id },
      })),
    });
  }
  const body = await request.json();
  const [session, weekly] = limits[body.auth_index ?? body.authIndex] ?? [0, 0];
  return Response.json({
    status_code: 200,
    body: JSON.stringify({
      plan_type: "pro",
      rate_limit: {
        primary_window: {
          used_percent: session,
          reset_at: inHours(3),
          limit_window_seconds: 18_000,
        },
        secondary_window: {
          used_percent: weekly,
          reset_at: inHours(80),
          limit_window_seconds: 604_800,
        },
      },
    }),
  });
};
