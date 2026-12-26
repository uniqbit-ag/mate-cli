import { describe, expect, it } from "bun:test";
import type { ErrorComponentProps } from "@tanstack/react-router";

await import("../../test/dom");
const { render } = await import("@testing-library/react");
const { STUDIO_RESTART_BUILD_CHANGED, STUDIO_RESTART_HEADER } =
  await import("@uniqbit/mate-core/studio");
const { ViewError } = await import("./view-error");

const shown = (error: unknown) => {
  const view = render(<ViewError {...({ error, reset: () => {} } as ErrorComponentProps)} />);
  const text = view.container.textContent;
  view.unmount();
  return text;
};

describe("view error", () => {
  it("asks for a restart on the server's marked restart answer", () => {
    const answer = new Response(null, {
      status: 503,
      headers: { [STUDIO_RESTART_HEADER]: STUDIO_RESTART_BUILD_CHANGED },
    });
    expect(shown(answer)).toContain("Restart Studio");
  });

  it("leaves another 503 to the usual display", () => {
    expect(shown(new Response(null, { status: 503 }))).not.toContain("Restart Studio");
  });
});
