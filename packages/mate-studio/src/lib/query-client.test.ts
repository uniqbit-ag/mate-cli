import { afterEach, describe, expect, it } from "bun:test";

await import("../../test/dom");
const { STUDIO_RESTART_BUILD_CHANGED, STUDIO_RESTART_HEADER } =
  await import("@uniqbit/mate-core/studio");
const { createStudioQueryClient, retryUnlessRestart } = await import("./query-client");
const { studioConnection, useConnectionState } = await import("../stores/connection");

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  studioConnection()?.dispose();
  useConnectionState.setState({ state: "online" });
});

function pinging(ping: () => Response) {
  const asked: string[] = [];
  globalThis.fetch = (async (input: unknown) => {
    asked.push(String(input));
    return ping();
  }) as unknown as typeof fetch;
  return asked;
}

const restartAnswer = (status: number) =>
  new Response(null, {
    status,
    headers: { [STUDIO_RESTART_HEADER]: STUDIO_RESTART_BUILD_CHANGED },
  });

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("studio query client", () => {
  it("probes after a failed query and takes the state from the probe", async () => {
    const asked = pinging(() => new Response(null, { status: 401 }));
    const client = createStudioQueryClient();
    await client
      .fetchQuery({
        queryKey: ["sessions"],
        queryFn: () => Promise.reject(new Error("Studio connection: signed-out")),
        retry: false,
      })
      .catch(() => {});
    await settle();
    expect(asked).toEqual(["/api/ping"]);
    expect(useConnectionState.getState().state).toBe("expired");
  });

  it("fails a query on the restart answer without retrying, and the probe reports restart", async () => {
    pinging(() => restartAnswer(204));
    const client = createStudioQueryClient();
    let attempts = 0;
    await client
      .fetchQuery({
        queryKey: ["specs"],
        queryFn: () => {
          attempts += 1;
          return Promise.reject(restartAnswer(503));
        },
      })
      .catch(() => {});
    await settle();
    expect(attempts).toBe(1);
    expect(useConnectionState.getState().state).toBe("restart");
  });

  it("retries any other failure up to three times", () => {
    const refused = new Response(null, { status: 503 });
    expect([0, 1, 2, 3].map((failures) => retryUnlessRestart(failures, refused))).toEqual([
      true,
      true,
      true,
      false,
    ]);
    expect(retryUnlessRestart(0, restartAnswer(503))).toBe(false);
  });

  it("keeps the server's rendering free of retries", () => {
    const page = globalThis.window;
    Reflect.deleteProperty(globalThis, "window");
    try {
      expect(createStudioQueryClient().getDefaultOptions().queries?.retry).toBe(0);
    } finally {
      globalThis.window = page;
    }
  });

  it("probes after a failed mutation and stays online when Studio answers", async () => {
    const asked = pinging(() => new Response(null, { status: 204 }));
    const client = createStudioQueryClient();
    await client
      .getMutationCache()
      .build(client, { mutationFn: () => Promise.reject(new Error("refused")) })
      .execute(undefined)
      .catch(() => {});
    await settle();
    expect(asked).toEqual(["/api/ping"]);
    expect(useConnectionState.getState().state).toBe("online");
  });
});
