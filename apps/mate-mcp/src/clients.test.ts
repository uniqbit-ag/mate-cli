import { expect, test } from "bun:test";

import { matchClient } from "./clients";

const TOKEN_CI = "acme-fake-ci-token-0000000000000001";
const TOKEN_TEAM = "acme-fake-team-token-00000000000002";

test("the matching client is found, and no client for a wrong or missing bearer", () => {
  const clients = [
    { name: "ci-bot", token: TOKEN_CI, scope: { companions: [], repositories: ["acme/app"] } },
    {
      name: "acme-team",
      token: TOKEN_TEAM,
      scope: { companions: ["acme-companion"], repositories: [] },
    },
  ];
  expect(matchClient(clients, TOKEN_TEAM)?.name).toBe("acme-team");
  expect(matchClient(clients, TOKEN_CI)?.scope).toEqual({
    companions: [],
    repositories: ["acme/app"],
  });
  expect(matchClient(clients, `${TOKEN_CI}x`)).toBeUndefined();
  expect(matchClient(clients, null)).toBeUndefined();
});
