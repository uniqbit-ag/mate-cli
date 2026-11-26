#!/usr/bin/env bun
import { createMate } from "@uniqbit/mate-core";
import {
  createClaudePlugin,
  createCompanionMentionsPlugin,
  createContextModePlugin,
  createGraphifyRetirementPlugin,
  createOpenCodePlugin,
  createOpenspecPlugin,
  createPiPlugin,
  createReactDoctorPlugin,
  createRtkPlugin,
  createTokensavePlugin,
} from "@uniqbit/mate-core/plugins";

import { version } from "../package.json";
import { createContext7Plugin } from "./plugins/context7";

const claude = createClaudePlugin();
const opencode = createOpenCodePlugin();
const pi = createPiPlugin();

const openspec = createOpenspecPlugin();
const reactDoctor = createReactDoctorPlugin();
const tokensave = createTokensavePlugin();
const rtk = createRtkPlugin();
// Temporary: delete with retire-graphify.ts in the second minor release after graphify's removal.
const graphifyRetirement = createGraphifyRetirementPlugin();
const context7 = createContext7Plugin();
const contextMode = createContextModePlugin();
const companionMentions = createCompanionMentionsPlugin();

const cli = createMate({
  config: {
    runtime: "bun",
    version,
    update: {
      packageName: "@uniqbit/mate",
      registry: "https://registry.npmjs.org/",
      enforce: true,
    },
    issueRepository: "uniqbit-ag/mate-cli",
  },
  plugins: [
    { plugin: opencode, policy: "required" },
    { plugin: claude, policy: "optional" },
    { plugin: pi, policy: "optional" },
    // A built-in workflow a companion opts into; Mate works without one.
    { plugin: openspec, policy: "optional" },
    { plugin: reactDoctor, policy: "optional" },
    { plugin: tokensave, policy: "optional" },
    { plugin: rtk, policy: "optional" },
    { plugin: graphifyRetirement, policy: "optional" },
    { plugin: context7, policy: "optional" },
    { plugin: contextMode, policy: "optional" },
    { plugin: companionMentions, policy: "optional" },
  ],
});

cli.run();
