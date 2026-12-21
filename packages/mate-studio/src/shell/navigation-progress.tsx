import { useRouterState } from "@tanstack/react-router";

export function NavigationProgress() {
  const pending = useRouterState({ select: (state) => state.status === "pending" });
  return (
    <div className="nav-progress" data-pending={pending ? "true" : "false"} aria-hidden="true" />
  );
}

export const VIEW_PLACEHOLDER_CLASS = "view-placeholder";

export function ViewPlaceholder() {
  return (
    <section className={`${VIEW_PLACEHOLDER_CLASS} grid gap-3.5 px-8 pt-2`} aria-busy="true">
      <span className="sr-only" role="status">
        Loading…
      </span>
      <span className="block h-3.5 w-[42%] rounded-[4px] bg-rule" />
      <span className="block h-3.5 w-[78%] rounded-[4px] bg-rule" />
      <span className="block h-3.5 w-[64%] rounded-[4px] bg-rule" />
    </section>
  );
}
