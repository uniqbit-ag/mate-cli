# Changelog

## [1.0.1](https://github.com/uniqbit-ag/mate-cli/compare/1.0.0...1.0.1) (2026-12-02)

## [1.0.1-canary.2](https://github.com/uniqbit-ag/mate-cli/compare/1.0.0...1.0.1) (2026-12-02)

### Bug Fixes

- **companion:** leave another companion's checkouts out of the link refresh ([a5b412f](https://github.com/uniqbit-ag/mate-cli/commit/a5b412fb7c77424452eb5cf34615b72c1bf9f46e))
- **companion:** refresh Claude links in linked worktrees and after sync ([779a571](https://github.com/uniqbit-ag/mate-cli/commit/779a571b445034e49ce570e4d95258baee95c63f))
- **guard:** keep main's -c refusals and settle finish review findings ([ad4a0fa](https://github.com/uniqbit-ag/mate-cli/commit/ad4a0fa6b4c883825fc53f41cc78d6d5215202e1))
- **guard:** restore refusals for commands that run a shell ([85701ee](https://github.com/uniqbit-ag/mate-cli/commit/85701ee0e048dde58003f55deb22fe9d5ce94d26))
- **openspec:** name REMOVED plus ADDED as the way to retire a scenario ([6145b00](https://github.com/uniqbit-ag/mate-cli/commit/6145b002ac917908846cbc7f243127ad1a6d85d2))
- **plugin:** name plugin install when mate plugin has no subcommand ([32f6403](https://github.com/uniqbit-ag/mate-cli/commit/32f64039ecbb4de386667fa806404c236dec2f2d))
- **plugins:** name the audience in doctor's missing-plugin remedy ([45a9595](https://github.com/uniqbit-ag/mate-cli/commit/45a95955a99bb3f2bd8e1d87cfeccd768a154ed8))

## [1.0.1-canary.1](https://github.com/uniqbit-ag/mate-cli/compare/1.0.0...1.0.1) (2026-12-02)

### Bug Fixes

- **artifact:** refuse unknown publish options and report deleted specs ([01b7203](https://github.com/uniqbit-ag/mate-cli/commit/01b72039817407294fd0bf34fc02d32cbda9c8c4))
- close artifact guard bypasses and keep confirm-only repository fallback ([9de2324](https://github.com/uniqbit-ag/mate-cli/commit/9de23249d429ac93ce10075d83c92acad5ed6c87))
- **companion:** keep companion skill edits on sync ([9a65d14](https://github.com/uniqbit-ag/mate-cli/commit/9a65d14309b1e5da8c1cd7e7c14c524e0c4c7059))
- **companion:** keep untracked files under managed folders on sync ([d3ba77d](https://github.com/uniqbit-ag/mate-cli/commit/d3ba77df05c696ab89548cf6a9c5bc05f6e12738))
- **companion:** read managed restore paths literally on sync ([4bd7bc4](https://github.com/uniqbit-ag/mate-cli/commit/4bd7bc47ee8ba9be9516e909c6e764f1ba067fb7))
- **friction:** ask for a standalone report command ([1c909cb](https://github.com/uniqbit-ag/mate-cli/commit/1c909cb63affab9a10ccb25428c35b76a190033f))
- **mate-core:** bind a shell variable only where straight-line text proves it ([7017339](https://github.com/uniqbit-ag/mate-cli/commit/7017339e1b1f150f445a9b54621b708a28a7260a))
- **mate-core:** expand shell variables the command assigns before judging an artifact redirect ([6c08574](https://github.com/uniqbit-ag/mate-cli/commit/6c085748a6d302818bc5550cd406d992251083ef))
- **mate-core:** keep a shell variable unresolved where the shell may still change it ([25abd44](https://github.com/uniqbit-ag/mate-cli/commit/25abd449f6a0bc1358c930bbf9e96550e0e69b0b))
- **mate-core:** keep refusing other cases of a tracked companion file's name ([73b1fee](https://github.com/uniqbit-ag/mate-cli/commit/73b1fee8fdfab8cdd2fe821b16cf5fc5bbf325e4))
- **mate-core:** let the fork check allow writes to ignored companion paths ([8f0627b](https://github.com/uniqbit-ag/mate-cli/commit/8f0627b7b2bfce9e0748d1b6000a0badc5d2f88a))
- **publish:** ask for a delta fix when main removed a stale requirement ([819a62b](https://github.com/uniqbit-ag/mate-cli/commit/819a62b8609e136553e8d144f29e6ce53c4f86f9))
- **publish:** name every stale requirement in a conflict ([3723714](https://github.com/uniqbit-ag/mate-cli/commit/3723714fa66a24f668c4abd3de905448d0db6ef0))
- settle friction sweep quick fixes ([45b578d](https://github.com/uniqbit-ag/mate-cli/commit/45b578de7a5f9a5af9a8848e21858a21637f2933))
- **skills:** keep legacy archives out of the publish re-run after a fetch ([bd731d6](https://github.com/uniqbit-ag/mate-cli/commit/bd731d602ec0b47ab46a05676ec968ecf7b95fc8))

## [1.0.1-canary.0](https://github.com/uniqbit-ag/mate-cli/compare/1.0.0...1.0.1) (2026-12-01)

### Features

- **triage:** pick the agent from an arrow-key menu ([a71bb22](https://github.com/uniqbit-ag/mate-cli/commit/a71bb226347a571f4650530bb483d583b14e3b52))
- **workflow:** hand off to apply through a fresh session ([d942801](https://github.com/uniqbit-ag/mate-cli/commit/d9428010d568327ecd32aaa1be77b4ba8d875782))

### Bug Fixes

- **triage:** keep the menu choice when keys follow enter ([3bb509c](https://github.com/uniqbit-ag/mate-cli/commit/3bb509c135b36aca2cd88e8a0993b7a8783e7682))
- **triage:** name the JSX-free selectors .ts ([6412e03](https://github.com/uniqbit-ag/mate-cli/commit/6412e0326f02fee2868cbc004e3fef5a10e49ce2))
- **workflow:** start a fresh session before apply on paths without reviews ([c575a11](https://github.com/uniqbit-ag/mate-cli/commit/c575a1160396e8632c335d182db3aa1d9bcba5c2))
- **workflow:** start a fresh session before apply when no change is named ([9902dab](https://github.com/uniqbit-ag/mate-cli/commit/9902dabef255d089fdc329f22d9f18fb8d9da821))

## [1.0.0](https://github.com/uniqbit-ag/mate-cli/compare/0.21.1...1.0.0) (2026-12-01)

### Features

- add Studio analyst chat view with harness-backed agent sessions ([a787070](https://github.com/uniqbit-ag/mate-cli/commit/a787070b17d8852b4212658ae3b259bac287c627))
- add Studio Work view to share, claim and carry changes ([3470fce](https://github.com/uniqbit-ag/mate-cli/commit/3470fce0f44d6a2a544996d9bfb2de09b4c48658))
- **openspec:** ask the mate-full proposal's Impact for doc pages that state an altered value ([af9dab1](https://github.com/uniqbit-ag/mate-cli/commit/af9dab120bc78678ce6ef2ca914a82d650a2ef80))
- **studio-chat:** accept user API keys (sk-ant-usr) as the chat credential ([5e89b7c](https://github.com/uniqbit-ag/mate-cli/commit/5e89b7c2bfa538454e92d1d7f900e4d9ada487ec))
- **studio-chat:** keep the conversation when leaving the Chat view ([b862d17](https://github.com/uniqbit-ag/mate-cli/commit/b862d17ae57e207fa33d83d1ad9e06b8e43a5c8e))
- **vscode:** archive and publish change actions in the sidebar ([87944b2](https://github.com/uniqbit-ag/mate-cli/commit/87944b2e27d18a6f84ae95f977e07373f078d86b))
- **vscode:** pick the agent for change actions from a submenu ([54a86c0](https://github.com/uniqbit-ag/mate-cli/commit/54a86c00bc836c6deeb2d90af3bec94f5cebbd36))
- **vscode:** take the change action runtime from allowedAgents ([4627870](https://github.com/uniqbit-ag/mate-cli/commit/462787015de4d8be47353c0fe8483f493df188e1))

### Bug Fixes

- address review findings in Work share, claim and take ([5fcd20c](https://github.com/uniqbit-ag/mate-cli/commit/5fcd20c521bd7748b10d3557eeb5cd9876297d2c))
- **friction:** name the subject types in the session guidance ([ded65f2](https://github.com/uniqbit-ag/mate-cli/commit/ded65f2269429353942afe5bf0cf4af3756106ec))
- **security:** allow a tilde in a jq file name only as a leading ~/ ([a50a798](https://github.com/uniqbit-ag/mate-cli/commit/a50a798098e3bf7f5326d8def01e6bf0e976b56d))
- **security:** exempt only the filter of a plain jq command ([44d8ca6](https://github.com/uniqbit-ag/mate-cli/commit/44d8ca6a13b50115ad0c51a41bab36310718b4f1))
- **security:** stop the secret check from refusing jq filters ([44d2078](https://github.com/uniqbit-ag/mate-cli/commit/44d2078718c5c637c3643fc3992aa6f5b362cae0))
- **studio-chat:** keep companion context inside the companion ([6623cdf](https://github.com/uniqbit-ag/mate-cli/commit/6623cdf0de482ba161c89558c64a5f6d6699fd7a))
- **studio-chat:** keep the chat working without the factory code ([85c6ae6](https://github.com/uniqbit-ag/mate-cli/commit/85c6ae6365eb535cfc196a9f25607101518c7fbe))
- **studio-chat:** settle review findings and simplify the chat ([dc88ff6](https://github.com/uniqbit-ag/mate-cli/commit/dc88ff64a5a1da1f747053f981803b0e181cd933))
- **studio:** drop "process" from the MCP view copy ([f13d75c](https://github.com/uniqbit-ag/mate-cli/commit/f13d75ce0441aee805cdcebe52004d4b10bc2b12))
- **studio:** sharpen Work states, prompts and take wording ([956363c](https://github.com/uniqbit-ag/mate-cli/commit/956363c7185c452e26a7d7379b3b244ed7f67e59))
- **test:** pass root test script args through to each package ([4b4f11e](https://github.com/uniqbit-ag/mate-cli/commit/4b4f11e8fbf0d108040a01207c9ffc6825d9a6a7))
- **vscode:** point the change action error at mate companion setup ([3038853](https://github.com/uniqbit-ag/mate-cli/commit/3038853d547b088191d4b5cc5b7a49b7df820475))
- **vscode:** publish the selected archive by its dated anchor ([accda11](https://github.com/uniqbit-ag/mate-cli/commit/accda1106d59673ccb25affb55e04b29f02381ad))
- **vscode:** read allowedAgents with the yaml parser ([9bf38c4](https://github.com/uniqbit-ag/mate-cli/commit/9bf38c42a865cc9fbfc39a3eb25d2d7dd6d1e723))
- **vscode:** submit ready changes with mate-submit-change ([5d1ba8c](https://github.com/uniqbit-ag/mate-cli/commit/5d1ba8c17410eb5490ea1c1c8ecc18d63837cc81))
- **workset:** close five Work gaps in sync, claim, share and focus ([c7df62e](https://github.com/uniqbit-ag/mate-cli/commit/c7df62e3e0e5338cb479d76782a30441f855c3f5))
- **workset:** extend own claims on Share and keep claims out of submit ([05b8674](https://github.com/uniqbit-ag/mate-cli/commit/05b8674208342c4ef076724583850fdc580e53f7))
- **workset:** judge claims by inbox group and close review gaps in Work ([fb7588a](https://github.com/uniqbit-ag/mate-cli/commit/fb7588a26a4be5776dd6c83c06490bf27107fb9e))
- **workset:** keep ignored files on take and guard Run with the card's start rule ([c3f6f0d](https://github.com/uniqbit-ag/mate-cli/commit/c3f6f0d7b45fb469ab4a3b0c3c5d64b89f7cd8bd))
- **wrappers:** borrow a projection in the openspec wrapper for a linked worktree ([9033dc6](https://github.com/uniqbit-ag/mate-cli/commit/9033dc64b976357bcdf5bfb5ce5dd16506ce4097))
- **wrappers:** end the openspec wrapper's walks in a deleted folder ([5453706](https://github.com/uniqbit-ag/mate-cli/commit/5453706742cd8763fe429f4e622a48b7020c2689))
- **wrappers:** lend nothing from a main worktree that git does not confirm ([b233708](https://github.com/uniqbit-ag/mate-cli/commit/b2337089b6ce5e43a95dc4a5f0bda8abc5caac51))

## [1.0.0-canary.10](https://github.com/uniqbit-ag/mate-cli/compare/0.21.1...1.0.0) (2026-11-30)

### Features

- **companion-link:** prefer companions already on this machine and replace on relink ([542e0ca](https://github.com/uniqbit-ag/mate-cli/commit/542e0ca6501f3d326ebce1170b967183ccdf25b5))
- **setup:** carry the companion's .mcp.json servers into the Claude wrap ([b8e565c](https://github.com/uniqbit-ag/mate-cli/commit/b8e565c19e18b640bb9ff544c672da344cd54fce))
- **studio:** add MCP Manager view to edit framework.yaml mcpManager ([766a72c](https://github.com/uniqbit-ag/mate-cli/commit/766a72ca86e261417fba58bc985fcd3ca86e43c5))

### Bug Fixes

- **bootstrap:** listen for signals before spawning Bun ([4a12221](https://github.com/uniqbit-ag/mate-cli/commit/4a122215861434b3e018682ec4533b69e958fc2c))
- **bootstrap:** listen for signals before spawning Bun ([22b7c7d](https://github.com/uniqbit-ag/mate-cli/commit/22b7c7d4b4f75c4fd598be09483b3547f4a20eea))
- **cli:** name a failed command's reason on stderr ([dd33ce9](https://github.com/uniqbit-ag/mate-cli/commit/dd33ce95ad37934cf3bf03fbbfcda8603ce8bb19))
- **companion-link:** show each companion's folder name before its path ([f955f57](https://github.com/uniqbit-ag/mate-cli/commit/f955f57f5850130c17a043262f70d20aa113ec45))
- **delivery:** refuse a delivery branch without commits of its own ([f01df79](https://github.com/uniqbit-ag/mate-cli/commit/f01df79b56beab5214b26e9b8f1ce2fb4148e563))
- **mcp-manager:** rewrite only the changed entries on save ([02c0d76](https://github.com/uniqbit-ag/mate-cli/commit/02c0d76b61b0400f987375d8baaddc212d304e0f))
- **mcp-manager:** satisfy noUncheckedIndexedAccess in parseHeaderRef ([58354d3](https://github.com/uniqbit-ag/mate-cli/commit/58354d36be924058ba28cb81b9c69cb040e49fea))
- **setup:** skip Capability-declared and malformed companion MCP entries ([4ae0898](https://github.com/uniqbit-ag/mate-cli/commit/4ae08980945d2bd45a65f0bf827fe2085c9b235c))
- **studio:** guard the MCP draft and close review findings ([26e6ae9](https://github.com/uniqbit-ag/mate-cli/commit/26e6ae9bf54d8014c9a5f07ca4cd3a2d02b4fda8))
- **studio:** keep search values as the text of the address ([83519fd](https://github.com/uniqbit-ag/mate-cli/commit/83519fde1ae698e56880264f1a3267a667193f0a))
- **studio:** keep the quotes of a search value that starts with one ([320ec90](https://github.com/uniqbit-ag/mate-cli/commit/320ec9006578a5bda537b77bd171eea16ec5f2b8))
- **studio:** move focus to Add server after a successful MCP Retry ([31ee0f1](https://github.com/uniqbit-ag/mate-cli/commit/31ee0f10f4d47dce25d69c43a5487cc2fd9a04e0))
- **studio:** stop the browser bundle reading process at import ([6befa5d](https://github.com/uniqbit-ag/mate-cli/commit/6befa5d361cbe8f533b712955f6130bf3aecc6f0))
- **studio:** write an object search value as JSON, not [object Object] ([0a462e5](https://github.com/uniqbit-ag/mate-cli/commit/0a462e529848e8a9c862705324118ec3e441032a))

## [1.0.0-canary.9](https://github.com/uniqbit-ag/mate-cli/compare/0.21.1...1.0.0) (2026-11-27)

### Features

- **mcp-manager:** declare companion MCP servers in framework.yaml ([08b9db4](https://github.com/uniqbit-ag/mate-cli/commit/08b9db4248fa0f5a5be131ae615a1bcd7a04b168))

### Bug Fixes

- **mcp-manager:** reattach finalize JSDoc; say older canaries reject audience mcpManager ([6972151](https://github.com/uniqbit-ag/mate-cli/commit/6972151d5a5ff387b31aa076fde77bb0907ccceb))
- **setup:** scope Claude hub teardown to the files hub apply wrote ([4c5d54d](https://github.com/uniqbit-ag/mate-cli/commit/4c5d54d3e406bdec4d575b0061e1eb389629d217))
- **workflow-turn:** ask for a step's change only when that change exists ([eff72be](https://github.com/uniqbit-ag/mate-cli/commit/eff72be6add16b7acf340596c662a75c70d72e71))
- **workflow-turn:** fetch the unnamed step's hand-off on a repeated stop too ([5126512](https://github.com/uniqbit-ag/mate-cli/commit/51265123631aaba6249194e5d13cae7ba301d6cc))

## [1.0.0-canary.8](https://github.com/uniqbit-ag/mate-cli/compare/0.21.1...1.0.0) (2026-11-25)

### Features

- archive each Delivery Group as publication would before submit pushes it ([d951609](https://github.com/uniqbit-ag/mate-cli/commit/d95160923489cd2eb10b72ce9b7b6639beb8bf27))
- **delivery:** check merges with local Git in artifact pending ([cd54290](https://github.com/uniqbit-ag/mate-cli/commit/cd542909b1db766c39068eba0ebe1549da0b32d4))
- **factory-host:** list a companion's installed plugins ([ae1f893](https://github.com/uniqbit-ag/mate-cli/commit/ae1f8937860fa9a105fe8f300dadaca80076c1c9))
- pin shared tool versions in one tool manifest ([a50ce6d](https://github.com/uniqbit-ag/mate-cli/commit/a50ce6d52c29e0bb2ef63cf268f4071f6b5f6237))
- **plugins:** add machine-local plugin declarations ([2e189a1](https://github.com/uniqbit-ag/mate-cli/commit/2e189a14581a1f6dc24c390e3a6ce44fd8b528ac))
- **plugins:** sync companion runtime settings after plugin install ([bc28a3b](https://github.com/uniqbit-ag/mate-cli/commit/bc28a3ba8e48ee62c9e547764b148e134428f6bc))
- **skills:** declare security manifests and narrow git pre-approvals ([6b1a6c6](https://github.com/uniqbit-ag/mate-cli/commit/6b1a6c627f82d59c0b0c0918ff0b1dd83d378706))
- **studio:** workspace layout for plugin views ([d0860d2](https://github.com/uniqbit-ag/mate-cli/commit/d0860d2132a2ee51f727c73bfc696ed3818f7c22))
- **triage:** start a triage session from one Friction Item ([9084316](https://github.com/uniqbit-ag/mate-cli/commit/908431690b6e34328cdfbb1c2e3f106bb04202c3))

### Bug Fixes

- check and report edited changes pushed on submit ([d9cce8f](https://github.com/uniqbit-ag/mate-cli/commit/d9cce8fd145b49f9a1f974323bedc7a3078b77ec))
- **container:** pin ca-certificates 20250419+deb13u1 ([fb7aa7f](https://github.com/uniqbit-ag/mate-cli/commit/fb7aa7feeac0597f20c97fbae65b49c0c5b25ae8))
- **delivery:** address review findings on the pending merge check ([1465266](https://github.com/uniqbit-ag/mate-cli/commit/14652667b24528d6e2758b8ae14cc3b041e822c2))
- **delivery:** bound the pending merge check and report failed fetches ([9d480f0](https://github.com/uniqbit-ag/mate-cli/commit/9d480f069dae7c15ff57ebb8874c0e9cd25253f0))
- **delivery:** confirm a merge for a group of another repository from inside a Working Repository ([b7fe6f3](https://github.com/uniqbit-ag/mate-cli/commit/b7fe6f3679d3512ff5bf591ca9b0fe335eefd75b))
- **delivery:** name what failed a check or a publish, answer --help before gates, and confirm merges from the companion ([93bb3ed](https://github.com/uniqbit-ag/mate-cli/commit/93bb3ed7fb49f14b92606a6d979ecc0a202d58e1))
- **delivery:** pre-flight advice names the submit to run again ([dfb262d](https://github.com/uniqbit-ag/mate-cli/commit/dfb262d02246c6775d3ea3f49a1e82fe21a3e9a6))
- **delivery:** pre-flight each member as the push leaves it ([595900a](https://github.com/uniqbit-ag/mate-cli/commit/595900a24ab1dfc7ab52c265f9f940a1152c8ec2))
- **delivery:** pre-flight reads dependencies and accepted blocks as publication and push do ([d0520d0](https://github.com/uniqbit-ag/mate-cli/commit/d0520d0af210b09b9b4502da1f7124090ed6e1bd))
- **delivery:** report OpenSpec's stderr when its JSON names no failing issue ([643b34b](https://github.com/uniqbit-ag/mate-cli/commit/643b34bc771eee07cd91202a5a1e3bc7d6b4479f))
- **delivery:** skip rechecking unchanged edited members, refuse their uncommitted work, and name why a group waits ([e375514](https://github.com/uniqbit-ag/mate-cli/commit/e3755147d1b4d8316270d2cb08e4f32257f7bc98))
- find RTK in its install directory and key local images on the tool manifest ([4ab91af](https://github.com/uniqbit-ag/mate-cli/commit/4ab91af449c4e5729042b825c38f28c664cfadf8))
- **friction:** keep no positional value as a command's subcommand ([b961c36](https://github.com/uniqbit-ag/mate-cli/commit/b961c36fa7e6163f68a516bb4bbe98635f9eb14f))
- install pinned RTK and prefer pinned Cargo for TokenSave ([aa59936](https://github.com/uniqbit-ag/mate-cli/commit/aa5993604e1ab29302caa735d516453187cc2b9f))
- keep edited members out of the archive alias ([57101bd](https://github.com/uniqbit-ag/mate-cli/commit/57101bde38f272d7cf75bbe270e5f31dad17365d))
- keep tool preflight spawn-free and drift warnings out of the Ink view ([c26ae34](https://github.com/uniqbit-ag/mate-cli/commit/c26ae3466b36ddc27d7de46d597540c04b04ba15))
- **plugins:** always ignore local plugin overrides ([875a8ab](https://github.com/uniqbit-ag/mate-cli/commit/875a8abdbedb158752c2814ec7b8135c48a65e61))
- **plugins:** close gaps in local plugin confinement and install ([168a3d0](https://github.com/uniqbit-ag/mate-cli/commit/168a3d01c19bbc3f1c26da832a77b0ce2ab6e957))
- **plugins:** keep local plugins out of restores and shared declarations ([38492c0](https://github.com/uniqbit-ag/mate-cli/commit/38492c02d4ecdbc1d55918a8280d9f5588310698))
- require the pinned TokenSave release's Rust before preferring Cargo ([c112a84](https://github.com/uniqbit-ag/mate-cli/commit/c112a842cf1171e8ada88afb3a45ebf3bdf1837c))
- **skills:** cover mate-create-report and match manifests to what skills run ([bdc14ad](https://github.com/uniqbit-ag/mate-cli/commit/bdc14adfea1d27f350441eab30a3e19337ec76f8))
- **skills:** keep mate-submit-change within the bundled skill budget ([1df034d](https://github.com/uniqbit-ag/mate-cli/commit/1df034d7e92b0b38fe432b0f1422a64a6c06a358))
- **skills:** skip the merge check in read-only pending calls ([34b8113](https://github.com/uniqbit-ag/mate-cli/commit/34b811339cdc3d5c730d10de8d0eb24e3e70f9ce))
- **studio:** restore the focus ring on Usage source rows ([083112e](https://github.com/uniqbit-ag/mate-cli/commit/083112e2c5f4ec23cb01053cd4966ec99fd98b27))
- **studio:** workspace view collapses the agent terminal, not the sidebar ([9b88181](https://github.com/uniqbit-ag/mate-cli/commit/9b88181158884108bd125caf4c792632df8d1b2b))

## [1.0.0-canary.7](https://github.com/uniqbit-ag/mate-cli/compare/0.21.1...1.0.0) (2026-11-23)

### Features

- add Friction recording switch to Studio's start page ([a68e1f8](https://github.com/uniqbit-ag/mate-cli/commit/a68e1f82a183a4ff6fa7ba64802ac41394c455d5))
- end mate cap friction list with mate triage as the next action ([336aa9a](https://github.com/uniqbit-ag/mate-cli/commit/336aa9a2cec4d53cca141f4668d505f43fe091f1))
- **friction:** mark friction fixed, reported or dismissed and filter lists by state ([1c80a3e](https://github.com/uniqbit-ag/mate-cli/commit/1c80a3ee3bd4ea2b8e197eaa8055f96595a4db8a))
- hand Mate problems to the person's agent with mate triage ([494838e](https://github.com/uniqbit-ag/mate-cli/commit/494838e6d0bb06d61e578c5848d9c1d27db0f86f))
- let agents report friction and nudge them at the friction point ([ae8a245](https://github.com/uniqbit-ag/mate-cli/commit/ae8a24577a9d36def6db68ccdcf1f6284119be83))
- list every companion's friction with mate cap friction list --all ([90ba36e](https://github.com/uniqbit-ag/mate-cli/commit/90ba36e540ac23d468a6e5ed8d5e390a829b3db8))
- make friction recording a machine setting ([0f19b65](https://github.com/uniqbit-ag/mate-cli/commit/0f19b6572d7ab82282e218f44e34fc204551b1af))
- make Studio's Friction view easier to triage ([5e777f8](https://github.com/uniqbit-ag/mate-cli/commit/5e777f865734a802296b1e1bdb9626d3b7440017))
- record guard refusals and failed agent commands as friction ([b23683a](https://github.com/uniqbit-ag/mate-cli/commit/b23683a668b62528e9a778ea32f225ffc6d7e5c3))
- show recorded friction in Studio with a recording switch ([0e0da75](https://github.com/uniqbit-ag/mate-cli/commit/0e0da756f184bf460449979e85aa265cbb5ff566))
- show the paths and flags each friction group named, with readable counts and times ([798cad4](https://github.com/uniqbit-ag/mate-cli/commit/798cad445dd0dc292bd04c6b47f79cadf5456c23))
- **studio:** filter, sort and mark friction in Studio ([b2074b6](https://github.com/uniqbit-ag/mate-cli/commit/b2074b6e9023d95f8c54a59b518354a1eaea18c6))
- **studio:** show a lost connection and recover from it ([d1ed9dd](https://github.com/uniqbit-ag/mate-cli/commit/d1ed9dd2fc19593ee3dcdf14a1043e8e17ff92a6))
- **studio:** simplify the friction view to collapsed rows and compact filters ([2556b9e](https://github.com/uniqbit-ag/mate-cli/commit/2556b9e9834098ea76bb246ccf429d16206cc0ed))

### Bug Fixes

- answer mate cap <namespace> --help with the namespace's commands ([673a98f](https://github.com/uniqbit-ag/mate-cli/commit/673a98f3fe68c50dcff47b4fa99abf28ccbc8592))
- **friction:** keep 90 days of records and scope lists to a companion ([1eb9872](https://github.com/uniqbit-ag/mate-cli/commit/1eb98728cfaa7b703c174bfa0f18d571606cf43b))
- **friction:** keep flag values out of records and triage read-only ([2257581](https://github.com/uniqbit-ag/mate-cli/commit/22575814de381cbf6192bf978cae140376ecf9f9))
- **friction:** keep no shell command in refusal events ([3d9dfef](https://github.com/uniqbit-ag/mate-cli/commit/3d9dfefa50c4be3afac980af32d5188906c0b3b7))
- **friction:** keep report states when the log is unreadable, and a record when pruning fails ([178215e](https://github.com/uniqbit-ag/mate-cli/commit/178215efab43d4206382cd7516a32dca37e3e368))
- **friction:** let a nudged report run while an update or install is pending ([dbf5bef](https://github.com/uniqbit-ag/mate-cli/commit/dbf5befaaacdebe0f9bf695ed89098dfb8ccc19f))
- **friction:** name the cap command in fingerprints, and mask values as whole words ([b7aa1a4](https://github.com/uniqbit-ag/mate-cli/commit/b7aa1a41f4b04f88ce07fa2f62c73c63f9c8c585))
- **friction:** record no hook-started workflow next, and never throw from recording ([ac305a7](https://github.com/uniqbit-ag/mate-cli/commit/ac305a72c13abde65e786a1aca1389914f8e924a))
- **friction:** skip events without detail and report list usage as JSON ([2663165](https://github.com/uniqbit-ag/mate-cli/commit/266316523becb0252ea793482ebe761dd7d30d07))
- keep friction evidence free of heredoc bodies, assigned values and echoed arguments ([4a3a065](https://github.com/uniqbit-ag/mate-cli/commit/4a3a065f2f36e53c2509af70f8dd0e1494144ae5))
- keep global RTK setup on companion sync ([40d9b46](https://github.com/uniqbit-ag/mate-cli/commit/40d9b460ee3415fb9e7f43a8dec8a27ea80e1c3a))
- limit RTK uninstall to providers the saved config used ([8451e4f](https://github.com/uniqbit-ag/mate-cli/commit/8451e4f31da1e8afd3bdcd902e98229eb9e9e876))
- scope and scan the triage friction copy, and keep hook and secret noise out of friction ([5b96fd6](https://github.com/uniqbit-ag/mate-cli/commit/5b96fd68d5377da9a5a4ec5195e3772bd139d5c0))
- **studio:** align the friction view's facts, details and filters ([3f2d1f0](https://github.com/uniqbit-ag/mate-cli/commit/3f2d1f0ee475c5a099e5f22cb1ba62a2de5c9505))
- **studio:** keep focus on a control when friction forms, filters and retries change ([ea0da4b](https://github.com/uniqbit-ag/mate-cli/commit/ea0da4bc9a8c7229f9838891e5be742c314a212e))
- **test:** keep agent-runtime detection out of the isolated test home ([aeb6d30](https://github.com/uniqbit-ag/mate-cli/commit/aeb6d3058739a0af301a0e23678dc83d35ef4889))
- **triage:** accept an agent's mark only from the triage that started it, and quote mark targets ([22002ae](https://github.com/uniqbit-ag/mate-cli/commit/22002ae41fea048759c7f79571e21950e185dce5))
- **triage:** withhold paths and flags of flagged friction events ([b3d199d](https://github.com/uniqbit-ag/mate-cli/commit/b3d199dd54ae923f64e0c3fc610650155f70c68f))

### Reverts

- Revert "test: purge the shared DOM between studio tests" ([5a77775](https://github.com/uniqbit-ag/mate-cli/commit/5a7777504e589a99e00326d8af092bd3a39d9172))

## [1.0.0-canary.6](https://github.com/uniqbit-ag/mate-cli/compare/0.21.1...1.0.0) (2026-11-21)

### ⚠ BREAKING CHANGES

- drop the factory from mate-core, Studio and the release, add factory-host
- move the Mate factory to github.com/uniqbit-ag/mate-factory
- `--json` from a Working Repository now prints
  `{ workingRepository, companions }` instead of `{ repositories }`. From a
  companion root it prints `{ companionPath, repositories }`.

### Features

- approve declared workflow run commands with mate workflow trust ([a8994d7](https://github.com/uniqbit-ag/mate-cli/commit/a8994d7e337c63fa346e2ed682538121ac497fff))
- compute the Path Position and hand off after each workflow turn ([3e12ed5](https://github.com/uniqbit-ag/mate-cli/commit/3e12ed516ca0645752d175ff1ed0c52148d93780))
- count turn reports from what mate workflow done recorded ([cf7f292](https://github.com/uniqbit-ag/mate-cli/commit/cf7f2924d8b03ee6272ba40b1bda74efdda29ce2))
- declare the Delivery Path and artifact types per companion ([73f69dd](https://github.com/uniqbit-ag/mate-cli/commit/73f69dd5ee5cccc90c4ab2d6e226e4ff37f99150))
- **factory:** add a dind Workset runtime for sandboxes without Sysbox ([618987d](https://github.com/uniqbit-ag/mate-cli/commit/618987df0c664ad4e6ebae280149bc783ba2479b))
- name an Umbrella Repository's children in its sessions ([ca744a5](https://github.com/uniqbit-ag/mate-cli/commit/ca744a5b035c480507f67f1cfce6ae52ff068022))
- **plugins:** extend plugin API for external plugins ([645b0b9](https://github.com/uniqbit-ag/mate-cli/commit/645b0b952a4371500313e7f9121ad4afd7741e89))
- **plugins:** let a plugin run a service next to Mate ([fa7e603](https://github.com/uniqbit-ag/mate-cli/commit/fa7e6039090b592e10c655976d5398ed796f0b89))
- rename the mate-v1 schema to mate-full, keep mate-v1 as an alias ([4c83db2](https://github.com/uniqbit-ag/mate-cli/commit/4c83db2ebfe68b114eeaf72f720c1fca71a5c2f8))
- show the connected companion in `mate companion list` ([f1a8d1c](https://github.com/uniqbit-ag/mate-cli/commit/f1a8d1c73b1cb00e92fb6b2ad49db985cf1037f8))
- submit changes to the companion inbox and publish Delivery Groups remotely ([5604424](https://github.com/uniqbit-ag/mate-cli/commit/5604424b94fcc3929c4a78bcb80e1c9e07a58288))
- **vscode:** rename the Ready to archive view to Ready to submit ([870f50a](https://github.com/uniqbit-ag/mate-cli/commit/870f50ac44b72ac93c867d15cb3692d3dd7f61bd))

### Bug Fixes

- clean up worktrees after a Delivery Group publish from a lagging checkout ([91d35b4](https://github.com/uniqbit-ag/mate-cli/commit/91d35b453dfdf13273dfba6bc7bd27421f034163))
- count only MATE_ARTIFACT_PATH as a Mate launch ([5d7420f](https://github.com/uniqbit-ag/mate-cli/commit/5d7420f4c6a7f927842709e5789a7111137ae895))
- detect bun on windows ([b819f5b](https://github.com/uniqbit-ag/mate-cli/commit/b819f5b114bcea8f5e27a5e4f7c257fdcc059318))
- **factory:** move submitted changes on to merge-wait and publish ([fa8161c](https://github.com/uniqbit-ag/mate-cli/commit/fa8161c92bd8410bc7a8465ad6713771eb19e8e1))
- find Bun at its install location on Windows ([8eddec6](https://github.com/uniqbit-ag/mate-cli/commit/8eddec6c4eea38b006d562eaab5470eb02a962bc))
- harden declared workflow runs and the turn hook's hand-off check ([bf32197](https://github.com/uniqbit-ag/mate-cli/commit/bf32197f0d339d5f35faa40aca346b37077fa4b9))
- harden the umbrella-children block and correct its docs ([c9681ed](https://github.com/uniqbit-ag/mate-cli/commit/c9681ed28c098543a102bd474cf0a79d179ad40d))
- **launch:** forward stop signals from before the agent starts ([ad23be3](https://github.com/uniqbit-ag/mate-cli/commit/ad23be3c22b2ba37908ca9251353551207b35914))
- **local:** let pack-local.sh create its temp dir with GNU mktemp ([d266ca7](https://github.com/uniqbit-ag/mate-cli/commit/d266ca7b4c7fbe2c70ce18aaaf468220e8c09e8b))

### Code Refactoring

- drop the factory from mate-core, Studio and the release, add factory-host ([865ac14](https://github.com/uniqbit-ag/mate-cli/commit/865ac146160cef3824bbc401dfee00efd4c0a3cb))
- move the Mate factory to github.com/uniqbit-ag/mate-factory ([c2bf66a](https://github.com/uniqbit-ag/mate-cli/commit/c2bf66a10595cd498ce3032ffde2c190afce51a1))

## [0.21.1](https://github.com/uniqbit-ag/mate-cli/compare/0.21.0...0.21.1) (2026-11-16)

### Features

- ignore root .worktreeinclude.local through Mate's managed git excludes ([6cc6b93](https://github.com/uniqbit-ag/mate-cli/commit/6cc6b931596d8cadc538efef538db6af4b3d6362))

## [0.21.0](https://github.com/uniqbit-ag/mate-cli/compare/0.20.0...0.21.0) (2026-11-13)

### ⚠ BREAKING CHANGES

- **plugins:** the union lockfile is gone. Companions that declare
  audiences commit one lockfile per audience
  (MATE_AUDIENCE=<name> mate install) before upgrading.

### Features

- add companion-wide usage reporting and Studio insights ([3d344e6](https://github.com/uniqbit-ag/mate-cli/commit/3d344e60f680660d2ff9b4f07915edbc3d8f60c9))
- add offline Studio guides for worktrees and VS Code ([f370bd5](https://github.com/uniqbit-ag/mate-cli/commit/f370bd59f27d3fd6f7855a25d5aa19227c8dc1e6))
- **ci:** check image lock drift on every PR ([2611609](https://github.com/uniqbit-ag/mate-cli/commit/2611609da3bf279d706e0c0b72b768013b05afa1))
- configurable Delivery Branch template via branchTemplate ([ec0e575](https://github.com/uniqbit-ag/mate-cli/commit/ec0e575f62a41e9bc11e20ebdac72a2f04221886))
- copy files listed in .worktreeinclude into worktrees before install ([7f95a0d](https://github.com/uniqbit-ag/mate-cli/commit/7f95a0d42325278de25d46bf685c82d06b244bcb))
- **factory:** add Git token access, companion and repository adding ([3faf6a4](https://github.com/uniqbit-ag/mate-cli/commit/3faf6a457cf3d6cb44bc19f3a752fa18416c6fd4))
- **factory:** open review reports in the panel, Later only before work begins ([db1cb8d](https://github.com/uniqbit-ag/mate-cli/commit/db1cb8d6f4f800ec9ce1b1c190693b30b471304a))
- link Umbrella Repositories and mirror their Workset worktrees ([d6de9ed](https://github.com/uniqbit-ag/mate-cli/commit/d6de9ed0d8ebb13e36282d6e1c9104be7d1a30ee))
- move a background Claude session's branch into a worktree with --take-branch ([3cb1042](https://github.com/uniqbit-ag/mate-cli/commit/3cb1042db9f52e5f3bc76096d763ca2fa1303d43))
- **opencode:** new sessions follow the last entered worktree ([d4e3dcb](https://github.com/uniqbit-ag/mate-cli/commit/d4e3dcb599efd5734d26cd5f096c8744cd95281e))
- **plugins:** install audience plugins only for the selected audience ([7f8f285](https://github.com/uniqbit-ag/mate-cli/commit/7f8f2854762cc4f3d3767ab555f2b2ff07889bf2))
- **rtk:** run git in entered worktrees and upgrade RTK best-effort ([e97b41a](https://github.com/uniqbit-ag/mate-cli/commit/e97b41af03d35c2ebedc0a7c2840e5520bebd21d))
- **skills:** slice features only when large and separable, with fewer slices ([f6cdced](https://github.com/uniqbit-ag/mate-cli/commit/f6cdcedafa3d8120b035fae7406e54e9bdfa4434))
- streamline Studio getting started guides ([f057371](https://github.com/uniqbit-ag/mate-cli/commit/f057371af400dbcbb1e5634b2da1eb3176d17f93))
- **studio:** add spec Graph view to the Library ([1c67435](https://github.com/uniqbit-ag/mate-cli/commit/1c6743547b595ef6e8d5069d303d38dd72a729d0))
- **studio:** search and filter specs by repository and Area ([0a0e14e](https://github.com/uniqbit-ag/mate-cli/commit/0a0e14efd62d0392c0768c50ac30bfee0ceb2219))
- **studio:** use Studio dropdowns for spec repository and Area filters ([5ceb532](https://github.com/uniqbit-ag/mate-cli/commit/5ceb53237173e71f2a673c16688dede312f03c37))
- umbrella session tooling and VS Code umbrella workspace ([a84ad73](https://github.com/uniqbit-ag/mate-cli/commit/a84ad739c0a9398f35c8f0fff652d616c4f997a7))
- **vscode:** add Ready to archive section and worktree New session ([c3adf05](https://github.com/uniqbit-ag/mate-cli/commit/c3adf05cce65eab990cd274ebe76ead4c52f164e))
- **vscode:** reload visible sections on an interval and on window focus ([55d9c3a](https://github.com/uniqbit-ag/mate-cli/commit/55d9c3a2ec82fafc9352386032be728af0ab3a51))
- **vscode:** report installed extension version and continue past failed editor ([b796a6a](https://github.com/uniqbit-ag/mate-cli/commit/b796a6aa37ceb462516b13a8f5b01a7a63d9ea6a))

### Bug Fixes

- confine factory broker exec environment ([e5562e7](https://github.com/uniqbit-ag/mate-cli/commit/e5562e745ebad65e5d251c037b19d18fde571d69))
- describe Overview task progress without implying agent activity ([f21fc4e](https://github.com/uniqbit-ag/mate-cli/commit/f21fc4e07c4061ff5b43302c6e65e99316644375))
- lock local release gate installs ([28b8137](https://github.com/uniqbit-ag/mate-cli/commit/28b81370bdfe369e54fc14d82e37431de70533df))
- **publish:** leave an entered worktree before publishing ([fdada37](https://github.com/uniqbit-ag/mate-cli/commit/fdada373c6cdb68d7b26f41eb15434e28a933abe))
- **security:** bind the VSIX to its release digest ([393d5d8](https://github.com/uniqbit-ag/mate-cli/commit/393d5d85ba56729b533f3d99766d0fac04a958a1))
- **security:** keep public npm calls away from the caller's npm config ([b35f127](https://github.com/uniqbit-ag/mate-cli/commit/b35f127c0ff5c2b094fffd67609a77450350c4ff))
- **security:** keep wraps inside the working repository ([480968b](https://github.com/uniqbit-ag/mate-cli/commit/480968be9e56bd99bde9a458f06b6fb5ca259d24))
- **security:** stop agents from weakening the secret policy file ([2a06732](https://github.com/uniqbit-ag/mate-cli/commit/2a06732180e9b193ab14fb342cdac606caf6b7a9))
- **simplify:** address review of backup isolation wording ([9fb1dc4](https://github.com/uniqbit-ag/mate-cli/commit/9fb1dc43fb03fa7610dc0548edc7a170866483aa))
- **simplify:** isolate pre-format backups per run ([26beaca](https://github.com/uniqbit-ag/mate-cli/commit/26beacaf6e73f19c8d8e02e45eab1f41c4a2e7c5))
- **studio:** correct spec graph data and canvas behaviour ([e39134f](https://github.com/uniqbit-ag/mate-cli/commit/e39134f5cf65dd3b50c9db92a6f9eeb09086a526))
- **studio:** issue an access token on every start and forbid framing ([6485977](https://github.com/uniqbit-ag/mate-cli/commit/6485977464da37e2d311913d44a9d2ff2ba2ed09))
- **studio:** link unbundled docs pages from guides to the published site ([7f977c4](https://github.com/uniqbit-ag/mate-cli/commit/7f977c4098eee736a3736472f0514136a96b1cfb))
- **studio:** move schema switch into human review ([69d25da](https://github.com/uniqbit-ag/mate-cli/commit/69d25da7de052938f9060a95333f391bacc933e1))
- **update:** compare local test builds by their release version ([1da9f97](https://github.com/uniqbit-ag/mate-cli/commit/1da9f974b072608be8f486f46aa964d5a8258bad))
- use extensionless imports for Claude plugin validation ([9664c7e](https://github.com/uniqbit-ag/mate-cli/commit/9664c7e931ce3cf8ff2c8642c17bfc97a0166bc0))

## [0.20.0](https://github.com/uniqbit-ag/mate-cli/compare/0.18.5...0.20.0) (2026-11-06)

## [1.0.0-canary.5](https://github.com/uniqbit-ag/mate-cli/compare/0.18.5...0.20.0) (2026-11-05)

## [1.0.0-canary.4](https://github.com/uniqbit-ag/mate-cli/compare/0.18.5...0.20.0) (2026-11-05)

### ⚠ BREAKING CHANGES

- share the Repository Link across worktrees

### Features

- **apply:** offer to use or create a named delivery branch ([55a452d](https://github.com/uniqbit-ag/mate-cli/commit/55a452dadbffe940629387eb4bda51275d7c4a47))
- **delivery:** keep the ticket only in the branch name ([376220f](https://github.com/uniqbit-ag/mate-cli/commit/376220fa569220f6a2ee1109ca5e12db375063f3))
- share the Repository Link across worktrees ([4fcaee6](https://github.com/uniqbit-ag/mate-cli/commit/4fcaee6d09b494534316f844afeaa3aa1d7fb79a))
- **studio:** control-room redesign, instant views, non-blocking watch ([681aaf7](https://github.com/uniqbit-ag/mate-cli/commit/681aaf71c00c1a7e051b46316077b3365a18efef))
- **update:** update an installed Mate editor extension with mate update ([63dd6dd](https://github.com/uniqbit-ag/mate-cli/commit/63dd6dd5e0b787adb75775d46ce52eb08a6064a1))
- **vscode:** add Mate VS Code extension, session registry, and mate vscode setup ([40552b3](https://github.com/uniqbit-ag/mate-cli/commit/40552b34bdf9e4df876ffab0e98019476b7c4942))
- **vscode:** background sessions with session state and registry hooks ([8fad0e3](https://github.com/uniqbit-ag/mate-cli/commit/8fad0e351ee56872e3d2f094e2a011f8c2351f9c))
- **vscode:** gate sidebar on managed workspace and clarify groups ([593d5ac](https://github.com/uniqbit-ag/mate-cli/commit/593d5ac5684622efed452e45d422219694713ff2))

### Bug Fixes

- keep mate working worktree working after a linked worktree is removed ([67e1e44](https://github.com/uniqbit-ag/mate-cli/commit/67e1e4476f2203b706316d723ba0c3bd5d261f01))
- **tokensave:** do not route calls to the worktree the MCP server already serves ([56e0b7f](https://github.com/uniqbit-ag/mate-cli/commit/56e0b7f29deb02db50f3ed8c4784c363da0b5ca8))

## [1.0.0-canary.3](https://github.com/uniqbit-ag/mate-cli/compare/0.18.5...0.20.0) (2026-11-05)

### Bug Fixes

- resolve host OpenTUI runtime in installed OpenCode plugin ([374cafb](https://github.com/uniqbit-ag/mate-cli/commit/374cafb1a99604f851982b5351f3cd0390251774))

## [1.0.0-canary.2](https://github.com/uniqbit-ag/mate-cli/compare/0.18.5...0.20.0) (2026-11-05)

### Bug Fixes

- **studio:** unhash Start manifest chunk so mate-core packs reproducibly ([1b10680](https://github.com/uniqbit-ag/mate-cli/commit/1b10680a2d349035d87180bc69655d762885aff6))

## [1.0.0-canary.1](https://github.com/uniqbit-ag/mate-cli/compare/0.18.5...0.20.0) (2026-11-05)

### ⚠ BREAKING CHANGES

- **companion:** name the workspace document after the repository
- **companion:** open workspace file and merge worktree detection settings
- detect merge state from local Git; drop gh auth token fallback
- **studio:** replace Studio roles with Engineering/Analysis modes
- add Companion Mentions plugin; ignore case in secret matching

### Features

- add Companion Mentions plugin; ignore case in secret matching ([062c8bd](https://github.com/uniqbit-ag/mate-cli/commit/062c8bd9e6b38e9564c2ae18fff4cbc1af16e1a6))
- add mate working worktree for parallel local Worksets ([105d7a9](https://github.com/uniqbit-ag/mate-cli/commit/105d7a9e5f1b182ffe4da62cd6734cb0306d5e0a))
- **claude:** deny SendFeedback to stop Claude feedback drafts in Mate sessions ([8916ebf](https://github.com/uniqbit-ag/mate-cli/commit/8916ebf03126230f179cc1dec6e59d628483baa0))
- **cli:** show phase progress in slow commands and plain tui banner ([facacf5](https://github.com/uniqbit-ag/mate-cli/commit/facacf57f65b90f44334eebebf459c2f1f1ac948))
- **companion:** name the workspace document after the repository ([f0e66dc](https://github.com/uniqbit-ag/mate-cli/commit/f0e66dcce5c2edcaa2d32e51657496ba34952b62))
- **companion:** open workspace file and merge worktree detection settings ([5a0b9a7](https://github.com/uniqbit-ag/mate-cli/commit/5a0b9a765dfe813dd049815e7b4061e652089b6c))
- **delivery:** record Jira tickets and resolve the Delivery Branch in one place ([67bb6b0](https://github.com/uniqbit-ag/mate-cli/commit/67bb6b04bc3d01fae4d2d4305d4e829b6bb2f4cd))
- detect merge state from local Git; drop gh auth token fallback ([0882840](https://github.com/uniqbit-ag/mate-cli/commit/08828409d6ca6244f467dcaa926c75925b187cf7))
- **install:** let each member opt into the tools a companion recommends ([d6a9b65](https://github.com/uniqbit-ag/mate-cli/commit/d6a9b654e0f8114fd1b52cd7d2c26fe350feeb90))
- let a second Mate leave the runtime directory alone ([8142a25](https://github.com/uniqbit-ag/mate-cli/commit/8142a255a6fbf05804c782ff24dbcb42ba7f43ac))
- load Companion Mentions in plain claude sessions ([bef4d05](https://github.com/uniqbit-ag/mate-cli/commit/bef4d05a937b809285fdca59acffa994f7346e79))
- move Studio to mate-studio app, extend factory runner and outcomes ([f1f8940](https://github.com/uniqbit-ag/mate-cli/commit/f1f8940b520fd8d6ca18d042ec50552a73c926ce))
- Next steps handoffs, stricter slicing test, compact apply ([5b504ed](https://github.com/uniqbit-ag/mate-cli/commit/5b504ed4619258ef7b1f323d595b733d4bde917c))
- **openspec:** tag tasks only with companion-installed skills ([1a2b618](https://github.com/uniqbit-ag/mate-cli/commit/1a2b6186d2009f9150d52f64ba82a8165541deb8))
- **publish:** retry transient remote failures and defer instead of failing ([c91229d](https://github.com/uniqbit-ag/mate-cli/commit/c91229d8abe1643d1c59a6c2b4b86a6929420fab))
- search the companion from any @ query; load a worktree's own plugin copy ([6fb81af](https://github.com/uniqbit-ag/mate-cli/commit/6fb81af867a78ebbe9793cd90cf2a0339d50efd0))
- **skills:** format skill handoffs for the current agent runtime ([ed49511](https://github.com/uniqbit-ag/mate-cli/commit/ed49511ba43c1265c728693bca30f645e8093fdd))
- **skills:** handoffs never offer optional commands ([fb460b5](https://github.com/uniqbit-ag/mate-cli/commit/fb460b5200559d50460613992962e7eb912b0f51))
- **skills:** keep Mate skill copies out of companion Git ([c8b605b](https://github.com/uniqbit-ag/mate-cli/commit/c8b605bbc99745cea6a5fda53d63649c6a08a132))
- software factory — factory image app, AFK runner, studio factory board, workset terminal and delivery branch ([a8dcd12](https://github.com/uniqbit-ag/mate-cli/commit/a8dcd12ba30749b8f5718c698b29e1e948bbd3f7))
- **studio:** hold view data, load views ahead and show navigation progress ([c890715](https://github.com/uniqbit-ag/mate-cli/commit/c8907152a88584e528cc80c8f975636e0a2ab753))
- **studio:** replace Studio roles with Engineering/Analysis modes ([f41b192](https://github.com/uniqbit-ag/mate-cli/commit/f41b192d2f29d78f5fbd8d0bcce3c3cf28bf49d1))
- **studio:** role switch, detached sidebar, and Business Analyst overview ([5d59e6b](https://github.com/uniqbit-ag/mate-cli/commit/5d59e6b439fa3051570cb037c88db2d46b55d742))
- **tokensave:** route code-graph calls to the session's worktree ([4ae5f23](https://github.com/uniqbit-ag/mate-cli/commit/4ae5f239273785db8ec3b85549247a602e24bd95))
- **tui:** render Ink screens as plain lines with a static log ([9b47236](https://github.com/uniqbit-ag/mate-cli/commit/9b472362b8c472db9a57bfaa6a2d5651389027b9))
- **worktree:** create worktrees for a change and offer them in apply ([666b63c](https://github.com/uniqbit-ag/mate-cli/commit/666b63c74e27d52adf3f642cabaa07d8ea7b6118))
- **worktree:** enter the change's worktree from the running session ([34540f5](https://github.com/uniqbit-ag/mate-cli/commit/34540f5f6ed189b77b97e57942010725a8441fd7))
- **worktree:** publish prunes the worktrees of a Workset it completes ([174db5f](https://github.com/uniqbit-ag/mate-cli/commit/174db5fc9ca79db6c634aa34aacd5ddc62debe30))

### Bug Fixes

- **bootstrap:** find a freshly installed Bun under ~/.bun/bin and explain setup without a TTY ([dea6703](https://github.com/uniqbit-ag/mate-cli/commit/dea6703da0e43bdc0fd98775f5f55102f9fdf820))
- close review findings in glob braces, secret folders and Mate lookups ([3ed5881](https://github.com/uniqbit-ag/mate-cli/commit/3ed588111bf7bd52c0bd8ed0745f8119726c3bcd))
- **graphify:** remove stale CLI hooks and stop counting Mate's wrapper as Graphify ([e43800d](https://github.com/uniqbit-ag/mate-cli/commit/e43800d6f7d43a57a9b76e612c52d8ab25e4e4d0))
- harden tokensave worktree routing and workset worktree setup ([7f28412](https://github.com/uniqbit-ag/mate-cli/commit/7f2841253212421da758f6b670a9141b311fb4ec))
- keep the openspec exclude line while another checkout's pointer is unreadable ([e09fb38](https://github.com/uniqbit-ag/mate-cli/commit/e09fb38074928dc489c058a5607184dd6baf8615))
- **mate-core:** pin the JSX runtime in every .tsx module ([b810b0c](https://github.com/uniqbit-ag/mate-cli/commit/b810b0c1e95900123bc8606edabc2041769c08aa))
- **mate-core:** skip prepack when packing in the Claude plugin packaging test ([cdaa0b8](https://github.com/uniqbit-ag/mate-cli/commit/cdaa0b8e15ba1f3fd43c794e0b59ef88a272634e))
- **opencode:** declare OpenTUI as an optional host-provided peer ([b8e9b48](https://github.com/uniqbit-ag/mate-cli/commit/b8e9b48b8dd684ec66a1514168cd3705f489776e))
- **opencode:** keep TUI staleness lines live when loaded from node_modules ([2980f13](https://github.com/uniqbit-ag/mate-cli/commit/2980f1323bc26604c97038af4c44ca4b280c050a))
- refuse search globs past the brace limit ([2f02569](https://github.com/uniqbit-ag/mate-cli/commit/2f02569a3e0e3f385558848e6e029e0d985fcf74))
- **setup:** install uv only for Graphify ([cff52c7](https://github.com/uniqbit-ag/mate-cli/commit/cff52c79d2e7ce009e2f87f29ceae3f3da62681d))
- **setup:** leave a recommended tool uninstalled once the member declined it ([08340fd](https://github.com/uniqbit-ag/mate-cli/commit/08340fdea6e7b87a2a8f0c7807057486f82ced92))
- **tokensave:** detect agent integration under CLAUDE_CONFIG_DIR and XDG_CONFIG_HOME ([84a2ec9](https://github.com/uniqbit-ag/mate-cli/commit/84a2ec91897ee3159b2e74f4f456c2425e614e1f))
- write worktree exclude lines to the shared Git folder ([55dc153](https://github.com/uniqbit-ag/mate-cli/commit/55dc153e1d26818384967f14f967e8d3f80958e8))

### Reverts

- Revert "feat: let a second Mate leave the runtime directory alone" ([ab64fca](https://github.com/uniqbit-ag/mate-cli/commit/ab64fca6c14a1cd72dd9f1eb02686129549ad766))

## [1.0.0-canary.0](https://github.com/uniqbit-ag/mate-cli/compare/0.18.5...0.20.0) (2026-10-29)

### ⚠ BREAKING CHANGES

- deliver changes through recorded branches and bundle OpenSpec
- add secret guardrails for agents, artifacts, and code indexes

### Features

- add local appliance test setup for mate-container ([b47a31c](https://github.com/uniqbit-ag/mate-cli/commit/b47a31ce81b190968caf9a9be5bab4a45266351f))
- add secret guardrails for agents, artifacts, and code indexes ([13c86c6](https://github.com/uniqbit-ag/mate-cli/commit/13c86c6dfc6c0b12dcc1dea12d216a5bda33b98f))
- adopt mate brand kit across docs, CLI, and TUI surfaces ([68de60e](https://github.com/uniqbit-ag/mate-cli/commit/68de60ec90ab1cb89c7842ac9f18c702ffd9df96))
- align report renderer and show-me skill with mate brand kit ([263e9dd](https://github.com/uniqbit-ag/mate-cli/commit/263e9dd7635c41aab70dfe93f829e13896c60079))
- block model Co-Authored-By trailers in agent commits ([8947a66](https://github.com/uniqbit-ag/mate-cli/commit/8947a66ab00701838c531d7fb2fd35b312ca422f))
- deliver changes through recorded branches and bundle OpenSpec ([4531d10](https://github.com/uniqbit-ag/mate-cli/commit/4531d101db4d4ad0a23f6cf6dec6369e518a687b))
- deliver companion instructions to Claude sessions and subagents ([ac966ba](https://github.com/uniqbit-ag/mate-cli/commit/ac966bad19650c687d82e6ee7c7b4c6c2df71eaf))
- disable plan mode, DesignSync and the Artifact tool in Mate-managed Claude sessions ([d9a1a9e](https://github.com/uniqbit-ag/mate-cli/commit/d9a1a9eb7b549f9732a5ac68ef10435251918448))
- let Capabilities ship Claude plugin directories ([2e59586](https://github.com/uniqbit-ag/mate-cli/commit/2e5958601c778e5014d321c734911a862193c747))
- link companion Claude commands into wrapped repositories ([a4adfe2](https://github.com/uniqbit-ag/mate-cli/commit/a4adfe21bf9e87c35aaaad3000f210ca8a702b53))
- move delta spec metadata into a `mate:delta` comment ([89ea037](https://github.com/uniqbit-ag/mate-cli/commit/89ea0378beb1933ad0b5add28e6af3d640a8f70d))
- open every Linked Companion in `mate companion open` ([680bc33](https://github.com/uniqbit-ag/mate-cli/commit/680bc33a92ac4335299e4727eaf93838b70b37a2))
- publish Capability Claude plugins to plain claude sessions via wrap ([cfeb860](https://github.com/uniqbit-ag/mate-cli/commit/cfeb860285e043ecc1cd0cc64ebb6769a4225f06))
- regenerate OpenSpec output only on companion setup and update ([b0c128f](https://github.com/uniqbit-ag/mate-cli/commit/b0c128f039b1d6b135357bc1cbe122b62876a305))
- render vault markdown with read/edit modes and in-place navigation ([dd91c34](https://github.com/uniqbit-ag/mate-cli/commit/dd91c345235d3716defd8d37aaf2f7cbb6a9313c))
- share brand palette between Studio and reports with scheme override ([1bf58eb](https://github.com/uniqbit-ag/mate-cli/commit/1bf58ebcef6a1455ea9f1620bbd33920ad9ea8d4))
- show-me draws behaviour changes as a resulting flowchart first ([072c512](https://github.com/uniqbit-ag/mate-cli/commit/072c512ddc01d396132fc1c5f033588a8c9c5a69))

### Bug Fixes

- deliver companion instructions through one hook channel for Claude ([a410fb2](https://github.com/uniqbit-ag/mate-cli/commit/a410fb257f3d77c9b966be3e02a8a02474362c62))
- drop unmatched Claude Write secret deny rules ([63e2f4c](https://github.com/uniqbit-ag/mate-cli/commit/63e2f4c4fb7eb29c7d13489979fe1c81457ce0ce))
- keep a section whole when the companion block sits inside it ([d6da0e7](https://github.com/uniqbit-ag/mate-cli/commit/d6da0e7648282029ced62bf742670cf9714a2adf))
- keep Capabilities from loading or shadowing Mate's own Claude plugin ([f44219c](https://github.com/uniqbit-ag/mate-cli/commit/f44219c5a09cacee840602a07de07f1d7fddf002))
- keep mate-simplify-code refactors behaviour-safe ([b6777d6](https://github.com/uniqbit-ag/mate-cli/commit/b6777d6fac04fb5b5b1d4fda86a1d65e64ed8d84))
- repair docs build and studio e2e assertions ([c7c1b17](https://github.com/uniqbit-ag/mate-cli/commit/c7c1b170861356818870b21e87b004d0c30df781))
- resolve artifact guard targets against repo root and skip heredoc bodies ([167dca9](https://github.com/uniqbit-ag/mate-cli/commit/167dca96f844d7ed07773ca28be836e0cc740ea6))
- stop `mate plugin install` from declaring flags as packages ([374b58a](https://github.com/uniqbit-ag/mate-cli/commit/374b58a10c6d05ba0381261624974689665ef286))
- surface npm install errors instead of silencing them ([5ae0009](https://github.com/uniqbit-ag/mate-cli/commit/5ae0009249701e6f2477dbe26023435089dbc620))
- tighten companion instruction trimming, scanning and writes ([30ff0c6](https://github.com/uniqbit-ag/mate-cli/commit/30ff0c6dbb7896468e0fb9b25168b3229a920324))

## [0.18.5](https://github.com/uniqbit-ag/mate-cli/compare/0.18.4...0.18.5) (2026-10-14)

### Bug Fixes

- keep Mate's spec frontmatter conventions in OpenSpec's config hooks ([4f715a5](https://github.com/uniqbit-ag/mate-cli/commit/4f715a5a27192188fb494dc9e16f326dd9d8c38b))
- keep reading companions that Mate 0.18.4 saved in the audiences.base shape ([5eb6653](https://github.com/uniqbit-ag/mate-cli/commit/5eb6653badf413c5fa108dc470336fb68cbb27a4))

### Reverts

- Revert "feat: isolate audience contributions across agent sessions" ([58cab2d](https://github.com/uniqbit-ag/mate-cli/commit/58cab2dc050fd12539dad7de98d7990d8c2960c1))

## [0.18.4](https://github.com/uniqbit-ag/mate-cli/compare/0.18.3...0.18.4) (2026-10-14)

### Features

- isolate audience contributions across agent sessions ([804a663](https://github.com/uniqbit-ag/mate-cli/commit/804a663acdd2454fce70c187d98e16508cf09312))
- project an OpenSpec store pointer into wrapped working repositories ([ebe64eb](https://github.com/uniqbit-ag/mate-cli/commit/ebe64eb8d0c3ec58f4c70f948f5a29dc97865b8c))

### Bug Fixes

- **container:** run the smoke-test version check under a scratch HOME ([f835192](https://github.com/uniqbit-ag/mate-cli/commit/f83519209f535a304cd001b5bbc14008eac87312))
- **opencode:** stop shared service sessions inheriting launch environment ([5975bdc](https://github.com/uniqbit-ag/mate-cli/commit/5975bdc637a43d9ac2e052506c7db668bfcde076))

## Unreleased

### Bug Fixes

- **opencode:** a bare `opencode` session no longer picks up another session's
  repository from the shared OpenCode background service, and no longer fails
  with `missing MATE_GUIDANCE_JSON in the launch environment`. The plugin now
  trusts its process environment only for a launch `mate opencode` started,
  and resolves everything else from the Projection Root. `mate opencode`
  injects the guidance payload only into launches that host their own server.

### Upgrade note

- **Restart the OpenCode background service once after upgrading.** The
  service keeps the plugin code it loaded at startup, so the fix takes effect
  only after it restarts: stop `opencode serve --service` (for example
  `pkill -f "opencode serve --service"`); the next `opencode` starts a fresh
  one. No further restarts are needed.

## [0.18.3](https://github.com/uniqbit-ag/mate-cli/compare/0.18.2...0.18.3) (2026-10-13)

### Features

- **claude:** wrap repo on mate claude launch and prepare plain sessions ([e8ab50c](https://github.com/uniqbit-ag/mate-cli/commit/e8ab50c9391c7c7f519164aa2884580dab0b9ea3))
- **container:** persist appliance agent logins on a home volume ([9d9f11b](https://github.com/uniqbit-ag/mate-cli/commit/9d9f11bfdbe70a901d87858475b4c094e01fcdd0))
- **openspec:** backfill writes canonical specs, expand untracked dirs ([d961285](https://github.com/uniqbit-ag/mate-cli/commit/d9612854a9514e607e2bf2f5eca7ad7bbdb16149))

### Bug Fixes

- **opencode:** wrap repo for OpenCode instead of overriding config dir ([3cf47aa](https://github.com/uniqbit-ag/mate-cli/commit/3cf47aa9a58db98510eb04650faff7be45d9ac7c))

## [0.18.3-canary.1](https://github.com/uniqbit-ag/mate-cli/compare/0.18.2...0.18.3) (2026-10-12)

### Features

- **audiences:** let an audience declare plugin-provided capabilities ([9b4acc5](https://github.com/uniqbit-ag/mate-cli/commit/9b4acc55cefac67cf4380a69c4a672aa0948696a))

## [0.18.3-canary.0](https://github.com/uniqbit-ag/mate-cli/compare/0.18.2...0.18.3) (2026-10-12)

### Features

- add companion audiences ([9b93c1b](https://github.com/uniqbit-ag/mate-cli/commit/9b93c1bfb0e0a990dd770aa62f35f38737862526))

## [0.18.2](https://github.com/uniqbit-ag/mate-cli/compare/0.18.1...0.18.2) (2026-10-08)

### Bug Fixes

- **container:** bump appliance pins, install OpenCode 2.x from npm ([acba211](https://github.com/uniqbit-ag/mate-cli/commit/acba21151dfe23d8e7cc11c87d5e2f3942d304fe))

## [0.18.1](https://github.com/uniqbit-ag/mate-cli/compare/0.18.0...0.18.1) (2026-10-08)

## [0.18.1-canary.5](https://github.com/uniqbit-ag/mate-cli/compare/0.18.0...0.18.1) (2026-10-08)

### Features

- **studio:** host agent-published reports in Studio ([ca763cb](https://github.com/uniqbit-ag/mate-cli/commit/ca763cb7c3b474122b0c195005dd226da3897309))
- **studio:** launch skill actions from the Specs view ([a1e8589](https://github.com/uniqbit-ag/mate-cli/commit/a1e8589dbd37a94fd3ac6d8a714fa7350d70b166))
- **studio:** use a copy icon button for spec prompts ([2513609](https://github.com/uniqbit-ag/mate-cli/commit/25136098f6aa11575269b8d83eef23d0a65cc097))

### Bug Fixes

- **studio:** keep the vault tree cost independent of repository size ([a03d37e](https://github.com/uniqbit-ag/mate-cli/commit/a03d37e9344594a497fdf7600c9b2ced9bc6682e))

## [0.18.1-canary.4](https://github.com/uniqbit-ag/mate-cli/compare/0.18.0...0.18.1) (2026-10-07)

## [0.18.1-canary.3](https://github.com/uniqbit-ag/mate-cli/compare/0.18.0...0.18.1) (2026-10-07)

### ⚠ BREAKING CHANGES

- **container:** appliance plugin allowlists are removed.

### Features

- **container:** accept capabilities provided by verified allowlisted plugins ([eee76ed](https://github.com/uniqbit-ag/mate-cli/commit/eee76edd03ea6273ebff154b1851f31ee3b9e50b))
- **container:** generate plugin files into the checkout at startup instead of checking drift ([f0effa2](https://github.com/uniqbit-ag/mate-cli/commit/f0effa23743977d0c31a8d69acb0ba30b097f9f9))
- **container:** restore companion plugins at startup, drop the plugin allowlist ([09b17b0](https://github.com/uniqbit-ag/mate-cli/commit/09b17b0417e3f85e4209f9cb59627b9889dfe866))
- **container:** warn on plugin-generated file drift instead of refusing to start ([0293bfa](https://github.com/uniqbit-ag/mate-cli/commit/0293bfa5793900ec5b8bc5a5c570bed4b00c1706))
- **studio:** apply a companion-configured default agent to terminal sessions ([257d208](https://github.com/uniqbit-ag/mate-cli/commit/257d20810f28c757871b60345fb4d32f69ef5145))

### Bug Fixes

- **container:** redact both startup tokens on every child error path ([c9b57a8](https://github.com/uniqbit-ag/mate-cli/commit/c9b57a813a80fb38ada8a36b63db147694f21b44))

## [0.18.1-canary.2](https://github.com/uniqbit-ag/mate-cli/compare/0.18.0...0.18.1) (2026-10-07)

### ⚠ BREAKING CHANGES

- `mate plugin verify` removed (use `mate doctor`); deprecated `mate launch <agent>` alias and top-level `hub` gate removed.

### Features

- adjusted git architecture flow ([ac02df2](https://github.com/uniqbit-ag/mate-cli/commit/ac02df255a783cde952ea9cb0c9aa46172ad8b1b))
- extract image-pins module, idea placeholder for pre-explore steps ([6705bb8](https://github.com/uniqbit-ag/mate-cli/commit/6705bb8e81e80da83f403f0410c419da3a4d6857))

### Code Refactoring

- fold plugin verify into doctor, drop launch alias ([4615be0](https://github.com/uniqbit-ag/mate-cli/commit/4615be0bec3eabe4222b190262f80f6f183a148f))

## [0.18.1-canary.1](https://github.com/uniqbit-ag/mate-cli/compare/0.18.0...0.18.1) (2026-10-06)

### ⚠ BREAKING CHANGES

- local releases no longer publish to npm.

### Features

- prefer SSH for HTTPS companion remotes with HTTPS fallback ([8859f52](https://github.com/uniqbit-ag/mate-cli/commit/8859f52e1886bf47d684a7d55605ef09352a2492))
- publish signed releases from CI with npm provenance ([bfacd61](https://github.com/uniqbit-ag/mate-cli/commit/bfacd61edd6fb9be56dc1df15b3eaa09f8bfea5e))

## [0.18.0](https://github.com/uniqbit-ag/mate-cli/compare/0.17.1...0.18.0) (2026-10-06)

### Bug Fixes

- commit Mate-managed skills on companion update and warn on overwritten edits ([d7e3a07](https://github.com/uniqbit-ag/mate-cli/commit/d7e3a0794954b189d7be25a18ffc2a37407ab387))

## [0.18.0-canary.0](https://github.com/uniqbit-ag/mate-cli/compare/0.17.1...0.18.0) (2026-10-06)

### Features

- install OpenCode skills into shared .agents/skills root ([4d1b159](https://github.com/uniqbit-ag/mate-cli/commit/4d1b159ab007186bdf0ad939749bdbbeebfba451))
- refresh satisfied install requirements and move skill credits to metadata ([d0692f6](https://github.com/uniqbit-ag/mate-cli/commit/d0692f65d3433d0c420fd3a8d739f83d2b5f9687))

### Bug Fixes

- **release:** hash packed tarball instead of parsing npm pack --json ([356486d](https://github.com/uniqbit-ag/mate-cli/commit/356486d45e9ef5ebd7191d5fad0b686a1a709aed))

## [0.17.1](https://github.com/uniqbit-ag/mate-cli/compare/0.17.0...0.17.1) (2026-10-06)

## [0.17.0](https://github.com/uniqbit-ag/mate-cli/compare/0.16.0...0.17.0) (2026-10-06)

### Bug Fixes

- block publish when packed tarballs differ from image lock pins ([41a48bb](https://github.com/uniqbit-ag/mate-cli/commit/41a48bb2c99bfabcd27aafa7b4b7fa31f75fef5d))
- gitignore OpenCode service state when opencode is enabled ([3546274](https://github.com/uniqbit-ag/mate-cli/commit/35462743014f4c2e52df51d6eb8989a0bea7c91c))
- integrate TokenSave with agent runtimes at image build time ([f3d9777](https://github.com/uniqbit-ag/mate-cli/commit/f3d9777a9f038e66781901e5a12b816521e8c9c0))
- launch OpenCode standalone so companion config reaches it ([7f146d3](https://github.com/uniqbit-ag/mate-cli/commit/7f146d3379cbc55254b7a55309fe4e3cea15a981))
- resolve OpenCode guidance from session directory; deflake tests ([a286afb](https://github.com/uniqbit-ag/mate-cli/commit/a286afbc36b026229bd8cb225fde0726536a2b96))
- stop mate cap index from killing running tokensave MCP servers ([cd72156](https://github.com/uniqbit-ag/mate-cli/commit/cd721567207fc60a144f10177be99ba69c671df4))

## [0.17.0-canary.14](https://github.com/uniqbit-ag/mate-cli/compare/0.16.0...0.17.0) (2026-10-05)

### Bug Fixes

- compare prerelease engine versions to release ranges ([47682be](https://github.com/uniqbit-ag/mate-cli/commit/47682be04e9c3d08486639e61790609e4b401060))

## [0.17.0-canary.13](https://github.com/uniqbit-ag/mate-cli/compare/0.16.0...0.17.0) (2026-10-05)

## [0.17.0-canary.12](https://github.com/uniqbit-ag/mate-cli/compare/0.16.0...0.17.0) (2026-10-05)

### Features

- add companion update command, drop container bundle test ([fcb645e](https://github.com/uniqbit-ag/mate-cli/commit/fcb645e134372c030972105eb0e386301bd208f6))
- add opencode plugin root entries for path-bound loading, raise tool output limits ([7f5f2e9](https://github.com/uniqbit-ag/mate-cli/commit/7f5f2e92c6b3cd7eb61a7e6a8c4e4c141866ad3e))
- **container:** verify and freeze dynamic plugins at startup ([d0a8f85](https://github.com/uniqbit-ag/mate-cli/commit/d0a8f85ec1c18a3e67fc4e3c86eab551413e515b))
- migrate opencode integration to @opencode/plugin v2 ([dac8cad](https://github.com/uniqbit-ag/mate-cli/commit/dac8cad3934cd198a9d284b88a63a1e389122a9a))
- smaller fixes, test adjustments ([7b3c558](https://github.com/uniqbit-ag/mate-cli/commit/7b3c5588cebb2cde6116cd13d5e65c72ef83d089))
- **studio:** dock the agent terminal as a right sidebar ([ec93835](https://github.com/uniqbit-ag/mate-cli/commit/ec9383586809cf95850a8c1678b71713977bf4fb))
- **studio:** list the vault fast and own every URL parameter in one module ([b7b1462](https://github.com/uniqbit-ag/mate-cli/commit/b7b14622fae67139efa1498c4ddb8162d4afcc55))
- upgraded opencode to plugin v2 ([c0eaa32](https://github.com/uniqbit-ag/mate-cli/commit/c0eaa325a5b026f7126b5c05c64cf097d6476587))

### Bug Fixes

- let companion update commit pre-dirty OpenSpec skills and commands ([99478ed](https://github.com/uniqbit-ag/mate-cli/commit/99478edc22a8d84be500a17e74cac9d58c26dffb))

## [0.17.0-canary.11](https://github.com/uniqbit-ag/mate-cli/compare/0.16.0...0.17.0) (2026-09-25)

### Features

- **studio:** add agent terminal and access token; serve Studio alone in the appliance ([a4980f4](https://github.com/uniqbit-ag/mate-cli/commit/a4980f4000b05851cfada91af33d01a20c6a181e))

### Bug Fixes

- **container:** wait for published packages before building the image ([9b5e927](https://github.com/uniqbit-ag/mate-cli/commit/9b5e92716e8f6c17f759256027cd34f14ca2dfb7))

## [0.17.0-canary.10](https://github.com/uniqbit-ag/mate-cli/compare/0.16.0...0.17.0) (2026-09-25)

### Bug Fixes

- added baseline for auto update fix ([fd13883](https://github.com/uniqbit-ag/mate-cli/commit/fd1388327667cbc495318dda283a9adcaa848e2b))

## [0.17.0-canary.9](https://github.com/uniqbit-ag/mate-cli/compare/0.16.0...0.17.0) (2026-09-24)

### Features

- **container:** register the preinstalled Context7 server ([11fc2e8](https://github.com/uniqbit-ag/mate-cli/commit/11fc2e8b836347a2430010e4b0775eb07f4e5c8a))

## [0.17.0-canary.8](https://github.com/uniqbit-ag/mate-cli/compare/0.16.0...0.17.0) (2026-09-24)

### Features

- **cli:** make launches prompt-free and use npx for Context7 ([a44b0b0](https://github.com/uniqbit-ag/mate-cli/commit/a44b0b03af133996761808cd4316e9a6be78ac6f))

## [0.17.0-canary.7](https://github.com/uniqbit-ag/mate-cli/compare/0.16.0...0.17.0) (2026-09-23)

### Features

- **cli:** register context7 as the installed context7-mcp server ([6eb2784](https://github.com/uniqbit-ag/mate-cli/commit/6eb2784589c4bd861414023ce2c116127f00ab1f))
- **container:** carry the SSH client and the Context7 server ([eec3c67](https://github.com/uniqbit-ag/mate-cli/commit/eec3c678186465ad278b4b3398d26ea8327aa65e))

### Bug Fixes

- **container:** start the session with --no-git unless Git sync is configured ([79e8e6d](https://github.com/uniqbit-ag/mate-cli/commit/79e8e6d9e91917206be6518574078f4a33389b8f))
- **studio:** make the vault editor read-only without --writable ([b9c9f66](https://github.com/uniqbit-ag/mate-cli/commit/b9c9f66d89797ede567ddecf7eabb2756018e3a9))

## [0.17.0-canary.6](https://github.com/uniqbit-ag/mate-cli/compare/0.16.0...0.17.0) (2026-09-22)

### Bug Fixes

- **core:** accept a plugin bound to a preinstalled copy at launch ([a9098eb](https://github.com/uniqbit-ag/mate-cli/commit/a9098ebfec5ef75c9224243c76b74c3ebbe2718e))

## [0.17.0-canary.5](https://github.com/uniqbit-ag/mate-cli/compare/0.16.0...0.17.0) (2026-09-22)

### Features

- **container:** add the Mate appliance image ([3da21a3](https://github.com/uniqbit-ag/mate-cli/commit/3da21a38112f1ba4d8dc85e36fde46a970a8cf2b))

### Bug Fixes

- **container:** prepare image locks before npm publish ([02bdfce](https://github.com/uniqbit-ag/mate-cli/commit/02bdfce9057959b4a7e2e086e46c6e46fe86533a))
- **core:** let a pinned deployment reach a session ([63668b4](https://github.com/uniqbit-ag/mate-cli/commit/63668b4546e8b96f01d7346a61f5c00f64b13614))

## [0.17.0-canary.3](https://github.com/uniqbit-ag/mate-cli/compare/0.16.0...0.17.0) (2026-09-22)

### Bug Fixes

- **core:** skip engines.node enforcement where no Node backs the runtime ([9281b5e](https://github.com/uniqbit-ag/mate-cli/commit/9281b5ee41aa5c596deb7a24f564f14e30fdad32))

## [0.17.0-canary.2](https://github.com/uniqbit-ag/mate-cli/compare/0.16.0...0.17.0) (2026-09-21)

## [0.17.0-canary.1](https://github.com/uniqbit-ag/mate-cli/compare/0.16.0...0.17.0) (2026-09-21)

## [0.17.0-canary.0](https://github.com/uniqbit-ag/mate-cli/compare/0.16.0...0.17.0) (2026-09-21)

### Features

- add companion launches and studio vault ([d33b8c6](https://github.com/uniqbit-ag/mate-cli/commit/d33b8c67b0fd9be68891022efc7016bdd42e88f7))
- add unattended deployment CLI ([5c76e08](https://github.com/uniqbit-ag/mate-cli/commit/5c76e08aa8954b431931c7b0369899cae6915521))

## Unreleased

### ⚠ BREAKING CHANGES

- **A managed launch now reports the agent's outcome as its own exit status.**
  `mate claude` and `mate opencode` previously printed the agent's result and
  exited zero regardless of how the agent ended. They now exit zero only when
  the agent exited zero. The JSON result is still printed, but it no longer
  stands in for the status. A caller that read success from a zero exit will
  now see agent failures.
- **A managed launch now forwards `SIGINT` and `SIGTERM` to the agent** and
  waits for that process to exit before exiting itself, so no agent is left
  running behind it. An agent that ends on a forwarded signal is reported as
  the signalled stop it was (`128 + signal`), which a caller can tell apart
  from an ordinary non-zero exit. At a terminal this is unchanged in practice:
  Ctrl-C reaches the whole foreground process group, so the agent is stopped
  once and the shell is returned.

Both apply to every launch on a default workstation; neither has an opt-out.
They are separate from the opt-in `MATE_UPDATE_POLICY=pinned` policy, which
changes only automatic update handling and which a workstation should not set.

### Features

- `mate companion register [path]` registers an already-configured Companion
  Repository without presenting a selection and without changing its
  configuration.
- `mate companion prepare --from <bundle> [path]` prepares a companion's
  machine-local dependency workspace by validating and copying a fully
  installed prebuilt bundle — no package manager, dependency resolution,
  download, or installation script.
- `MATE_UPDATE_POLICY=pinned` declares that an installation's version is fixed
  by the artifact it was built into: no update enforcement, banner, background
  registry check, or update-state read or write. Opt-in; absent the setting
  nothing changes.
- A declared Agent Runtime plugin reference is bound to a preinstalled package
  where the distribution supplies one, so the runtime loads installed files
  instead of resolving or downloading the published reference.

## [0.16.0](https://github.com/uniqbit-ag/mate-cli/compare/0.15.5...0.16.0) (2026-09-15)

## [0.16.0-canary.1](https://github.com/uniqbit-ag/mate-cli/compare/0.15.5...0.16.0) (2026-09-15)

### Bug Fixes

- make update checks channel-aware ([7c5af5a](https://github.com/uniqbit-ag/mate-cli/commit/7c5af5a216162d79b684170a7a2a64ea875b10ee))
- update Tokensave setup posture ([dfa0065](https://github.com/uniqbit-ag/mate-cli/commit/dfa0065fef97308ede2857ac9325283436ff3757))

## [0.16.0-canary.0](https://github.com/uniqbit-ag/mate-cli/compare/0.15.5...0.16.0) (2026-09-14)

### ⚠ BREAKING CHANGES

- remove the Headroom capability and proxied launches

### Features

- add artifact publish workflow ([c409b70](https://github.com/uniqbit-ag/mate-cli/commit/c409b70cdab80d3eed048516579cae955bd6e0ef))
- add companion git synchronization ([dce3366](https://github.com/uniqbit-ag/mate-cli/commit/dce33669f437a0ce621b826273eac639ec94a2f8))
- add companion skills and workflow transcript ([17d098c](https://github.com/uniqbit-ag/mate-cli/commit/17d098cb9c177cef5696237a41a57b0fd4ba8f37))
- add shared mate-skills library and mate-minimal schema ([63ec798](https://github.com/uniqbit-ag/mate-cli/commit/63ec798fb15ab346572f0a990f8f4d59b40622a0))
- add Studio skills inventory view ([0f80623](https://github.com/uniqbit-ag/mate-cli/commit/0f806236aca7866b84a86e704af6ab3b5887d2ab))
- add the mate studio local page ([719c5ae](https://github.com/uniqbit-ag/mate-cli/commit/719c5ae0541577394c04a40458cce25f4d374326))
- auto-repair recoverable install state ([6fe572e](https://github.com/uniqbit-ag/mate-cli/commit/6fe572e2dedc70e875d70e6043bbfe4958917f40))
- deliver companion guidance to unmanaged sessions ([77c580d](https://github.com/uniqbit-ag/mate-cli/commit/77c580dfb5b25069749f6c9a7b6d6090e4e605af))
- expand artifact workflows and companion guidance ([cfac2a3](https://github.com/uniqbit-ag/mate-cli/commit/cfac2a3755a4b049d9eae2d2cd58706bf999bca5))
- expand companion workflows and reports ([245b760](https://github.com/uniqbit-ag/mate-cli/commit/245b76039d2eb1b952be8b051f3f07bb0ccd06e5))
- keep wrap and the managed launches apart ([7ef4cfc](https://github.com/uniqbit-ag/mate-cli/commit/7ef4cfc9b418cb4790aed067988797f8db5b8e8e))
- mate wrap ([21776d4](https://github.com/uniqbit-ag/mate-cli/commit/21776d4f2cf136cbc5ef446401b1fcf628baafea))
- publish archived artifacts by anchor ([24aad02](https://github.com/uniqbit-ag/mate-cli/commit/24aad027fad9a684d33e498e8c9786d6a8d76ab0))
- publish archived artifacts by anchor ([2277767](https://github.com/uniqbit-ag/mate-cli/commit/2277767996e439c73180e3ce2af2ce2a95376dc5))
- remove the Headroom capability and proxied launches ([2410af0](https://github.com/uniqbit-ag/mate-cli/commit/2410af05c96ff216d0e791cec759686319d42af0))

### Bug Fixes

- auto-upgrade outdated OpenSpec installations ([d08fd8c](https://github.com/uniqbit-ag/mate-cli/commit/d08fd8c2d3d6f345a154865d8b4722210ec65b0d))
- remove projected Claude skills on unwrap ([6447e39](https://github.com/uniqbit-ag/mate-cli/commit/6447e3928d37f903403af07032d8a04b53d73a17))
- state the launch refusal's ordering precisely ([12e9a6d](https://github.com/uniqbit-ag/mate-cli/commit/12e9a6d02d7b37630159cbe5212aa7426995b4cd))
- support interactive Git during launch ([094ec47](https://github.com/uniqbit-ag/mate-cli/commit/094ec4782b032928189769dfb99e34efed330516))

## Unreleased

### Removed

- **BREAKING** The Headroom capability. `mate cap headroom [args...]` no longer exists, Headroom is no longer offered during setup, and `mate report` no longer collects Headroom savings.
- **BREAKING** Managed launches are no longer routed through a proxy. Mate supplies no `ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL` or provider `baseURL`; a caller that relied on Mate setting one must supply it in its own environment or OpenCode configuration.
- **BREAKING** The `rtk-capability-split-v1` configuration migration. A Companion Repository configured before RTK was split out of Headroom, upgrading directly to this release, will not have `rtk` back-filled — reselect RTK with `mate setup` if it is missing.

### Changed

- Loading a companion configuration is now a pure read: `ConfigStore.load()` writes nothing. Creating a configuration that does not yet exist is still a write.
- A `framework.yaml` still listing `{ name: "headroom" }` is inert. Loading succeeds, the entry is neither removed nor rewritten, and no migration strips it.

### Notes

- Mate no longer installs the `headroom-ai` uv tool and no longer removes it. Uninstall it manually with `uv tool uninstall headroom-ai`, and delete any leftover `.headroom/` directory. A detached `headroom proxy` started by an earlier release keeps running until it is killed or the machine restarts.

## [0.15.5](https://github.com/uniqbit-ag/mate-cli/compare/0.15.4...0.15.5) (2026-08-12)

## [0.15.5-canary.4](https://github.com/uniqbit-ag/mate-cli/compare/0.15.4...0.15.5) (2026-08-12)

### Features

- add local package packing workflow ([1261874](https://github.com/uniqbit-ag/mate-cli/commit/1261874c849b0c8c5a95a26c7f9e0ff49a51f255))

### Bug Fixes

- gitignore settings.local.json.bak in companion setup ([3d9f6fe](https://github.com/uniqbit-ag/mate-cli/commit/3d9f6fe6bab10ca7ccbf7a67433b43f35f4a064c))

## [0.15.5-canary.3](https://github.com/uniqbit-ag/mate-cli/compare/0.15.4...0.15.5) (2026-08-11)

### Bug Fixes

- dispatch hub-scoped capability setup hooks ([88ee075](https://github.com/uniqbit-ag/mate-cli/commit/88ee075aa3ded12f69a8ccbaa3f4e13aaa558fdb))

## [0.15.5-canary.2](https://github.com/uniqbit-ag/mate-cli/compare/0.15.4...0.15.5) (2026-08-11)

### Features

- re-resolve canary plugin versions on every install ([dbfdce6](https://github.com/uniqbit-ag/mate-cli/commit/dbfdce685dd4dd41c3ad2bf87e25c4d248b2960b))

### Bug Fixes

- narrow managed MCP gitignore entry ([99fde4b](https://github.com/uniqbit-ag/mate-cli/commit/99fde4b7d7995a3ba1026329715a68436bfac0b8))
- restore companion workspace injection ([8711c96](https://github.com/uniqbit-ag/mate-cli/commit/8711c964bbd8558274db44d5facdbf8e8957f99d))

## [0.15.5-canary.1](https://github.com/uniqbit-ag/mate-cli/compare/0.15.4...0.15.5) (2026-08-11)

### Features

- add workspace list/materialize commands and mate-vscode extension ([2ebf515](https://github.com/uniqbit-ag/mate-cli/commit/2ebf515a551dc9a37dfa01fe45d8d5f449dd1a79))
- expand workspace and OpenSpec tooling ([55bba6f](https://github.com/uniqbit-ag/mate-cli/commit/55bba6f802f9afba76e66845da25cce81ef24fdb))

### Bug Fixes

- **openspec:** reconcile canonical frontmatter on finish ([3f87bb7](https://github.com/uniqbit-ag/mate-cli/commit/3f87bb7a081a67114849be7d2a713a3ffbfb06ea))

## [0.15.5-canary.0](https://github.com/uniqbit-ag/mate-cli/compare/0.15.4...0.15.5) (2026-08-06)

### Features

- distinguish canonical spec frontmatter ([61f15bc](https://github.com/uniqbit-ag/mate-cli/commit/61f15bcc2dd675e66bd9891eae3ec36db75609f4))
- refine OpenSpec scope guidance ([2e21492](https://github.com/uniqbit-ag/mate-cli/commit/2e2149210a1cd5e3f744d9a5994a24b7201988e4))

## [0.15.4](https://github.com/uniqbit-ag/mate-cli/compare/0.15.3...0.15.4) (2026-08-05)

## [0.15.4-canary.12](https://github.com/uniqbit-ag/mate-cli/compare/0.15.3...0.15.4) (2026-08-05)

### Features

- **setup:** add agent-definition runtime contributions for openspec backfill ([74df601](https://github.com/uniqbit-ag/mate-cli/commit/74df601311a2b5d7126155146d51c3ce0f90eef8))

### Bug Fixes

- **opencode:** scope archive snapshots per tool call, retire legacy finish skill ([8637772](https://github.com/uniqbit-ag/mate-cli/commit/8637772e8251cfc42042a2c412564a12b6d91aab))
- **orchestrator:** harden companion git sync merge and error handling ([dc55d9f](https://github.com/uniqbit-ag/mate-cli/commit/dc55d9f1a386cc828bd93c52bc12c9eb42777e16))

## [0.15.4-canary.11](https://github.com/uniqbit-ag/mate-cli/compare/0.15.3...0.15.4) (2026-08-05)

### Features

- **setup:** support hub-scoped setup limited to MCP contributions ([7b7286f](https://github.com/uniqbit-ag/mate-cli/commit/7b7286f0aa351da12d3cba3ef4453b1359d8670e))

## [0.15.4-canary.10](https://github.com/uniqbit-ag/mate-cli/compare/0.15.3...0.15.4) (2026-08-04)

## [0.15.4-canary.9](https://github.com/uniqbit-ag/mate-cli/compare/0.15.3...0.15.4) (2026-08-04)

## [0.15.4-canary.8](https://github.com/uniqbit-ag/mate-cli/compare/0.15.3...0.15.4) (2026-08-04)

### Features

- allow plugin install in hub roots; gate hub cmds off companions ([a6cdefc](https://github.com/uniqbit-ag/mate-cli/commit/a6cdefcc3acc4925c34fe53f9a8fafd9bf952f94))

## [0.15.4-canary.7](https://github.com/uniqbit-ag/mate-cli/compare/0.15.3...0.15.4) (2026-08-04)

## [0.15.4-canary.6](https://github.com/uniqbit-ag/mate-cli/compare/0.15.3...0.15.4) (2026-08-04)

### Bug Fixes

- prevent guidance install in hub roots ([b04e5b6](https://github.com/uniqbit-ag/mate-cli/commit/b04e5b62c257ed0e0fe2934a854007701abdcc0e))

## [0.15.4-canary.5](https://github.com/uniqbit-ag/mate-cli/compare/0.15.3...0.15.4) (2026-08-03)

## [0.15.4-canary.4](https://github.com/uniqbit-ag/mate-cli/compare/0.15.3...0.15.4) (2026-08-03)

### Bug Fixes

- initialize hub config with complete defaults ([13ae295](https://github.com/uniqbit-ag/mate-cli/commit/13ae2953c6f2e16bcdd84ab14670ab26f793c0bd))

## [0.15.4-canary.3](https://github.com/uniqbit-ag/mate-cli/compare/0.15.3...0.15.4) (2026-08-03)

## [0.15.4-canary.2](https://github.com/uniqbit-ag/mate-cli/compare/0.15.3...0.15.4) (2026-08-03)

## [0.15.4-canary.1](https://github.com/uniqbit-ag/mate-cli/compare/0.15.3...0.15.4) (2026-08-03)

### Features

- add companion hub commands ([cdf634f](https://github.com/uniqbit-ag/mate-cli/commit/cdf634f8f508ef2c3fd6c87af981fae89899209c))
- add mate plugin install command and registry-hint diagnostics ([38b5b07](https://github.com/uniqbit-ag/mate-cli/commit/38b5b07aea325d1dd4a81e297a6bc73bb0fd99bd))

### Bug Fixes

- enforce unfinished OpenSpec artifact finishing ([3a3c1d4](https://github.com/uniqbit-ag/mate-cli/commit/3a3c1d43a3b1118b30793d43007534a5bd40146d))
- remove implicit hub editor opening ([92a1ab9](https://github.com/uniqbit-ag/mate-cli/commit/92a1ab96de142d9e2ca94838dc073763b553a37d))

## [0.15.4-canary.0](https://github.com/uniqbit-ag/mate-cli/compare/0.15.3...0.15.4) (2026-07-30)

## [0.15.3](https://github.com/uniqbit-ag/mate-cli/compare/0.15.2...0.15.3) (2026-07-29)

## [0.15.3-canary.0](https://github.com/uniqbit-ag/mate-cli/compare/0.15.2...0.15.3) (2026-07-29)

### Bug Fixes

- correct RTK install fallback URL ([080b3fd](https://github.com/uniqbit-ag/mate-cli/commit/080b3fd92a2ff0a8960056a83edc77f8643c9729))

## [0.15.2](https://github.com/uniqbit-ag/mate-cli/compare/0.15.1...0.15.2) (2026-07-29)

## [0.15.2-canary.1](https://github.com/uniqbit-ag/mate-cli/compare/0.15.1...0.15.2) (2026-07-29)

### Bug Fixes

- install OpenSpec when capability is enabled ([6e1ca68](https://github.com/uniqbit-ag/mate-cli/commit/6e1ca68cf611131fe73b5e00186d2c3a0d3e9961))
- isolate test git configs from global excludesFile ([e825306](https://github.com/uniqbit-ag/mate-cli/commit/e82530605a22c6895d59e9c03df0d6aa1ac82be8))
- validate Rust before TokenSave install ([72e0fcd](https://github.com/uniqbit-ag/mate-cli/commit/72e0fcd3bb5321efc7d6eff40964372040b4a1bf))

## [0.15.2-canary.0](https://github.com/uniqbit-ag/mate-cli/compare/0.15.1...0.15.2) (2026-07-29)

### Features

- improve reports and dynamic plugin command discovery ([eb5254a](https://github.com/uniqbit-ag/mate-cli/commit/eb5254ace0b8bde95a2f489472640a4e27435c51))
- support structured report documents ([e1aaeb9](https://github.com/uniqbit-ag/mate-cli/commit/e1aaeb9de38c6f6ecaab91affaa154af1cfc5dba))

## [0.15.1](https://github.com/uniqbit-ag/mate-cli/compare/0.15.0...0.15.1) (2026-07-29)

### Bug Fixes

- gate report command on installation ([89b5ed1](https://github.com/uniqbit-ag/mate-cli/commit/89b5ed1476d3ce2be07b264a75681155e9957f64))

## [0.15.1-canary.4](https://github.com/uniqbit-ag/mate-cli/compare/0.15.0...0.15.1) (2026-07-28)

### Bug Fixes

- apply command-specific CLI gates ([cd92791](https://github.com/uniqbit-ag/mate-cli/commit/cd9279124991cd09b99d73883785a7659c69d715))
- standardize setup guidance and dependency ignores ([46cbb2d](https://github.com/uniqbit-ag/mate-cli/commit/46cbb2dba96217ef6db05aeb3b310872ed960163))

## [0.15.1-canary.3](https://github.com/uniqbit-ag/mate-cli/compare/0.15.0...0.15.1) (2026-07-28)

### Features

- support companion-declared dynamic plugins ([e522fd5](https://github.com/uniqbit-ag/mate-cli/commit/e522fd5116740e4bf7ba9c517a61bff2ab83aeb5))

### Bug Fixes

- scope update state and delegate tokensave setup ([c82cacc](https://github.com/uniqbit-ag/mate-cli/commit/c82caccc7904448c11cac457e5f7a342c351d406))

## [0.15.1-canary.2](https://github.com/uniqbit-ag/mate-cli/compare/0.15.0...0.15.1) (2026-07-28)

### Features

- separate framework identity from invocation command name ([9467630](https://github.com/uniqbit-ag/mate-cli/commit/946763071344705bba3f6a39bdc9b6fb1c44770f))

### Bug Fixes

- allow Claude config writes and existing artifact edits ([a1d55cb](https://github.com/uniqbit-ag/mate-cli/commit/a1d55cb06b71031ebf09a445b0b7a97f9041d8fb))

## [0.15.1-canary.1](https://github.com/uniqbit-ag/mate-cli/compare/0.15.0...0.15.1) (2026-07-27)

### Features

- add context-mode capability and launch preflight ([bc73844](https://github.com/uniqbit-ag/mate-cli/commit/bc73844632ba16e88788315ada59f6fbbec1454a))

## [0.15.1-canary.0](https://github.com/uniqbit-ag/mate-cli/compare/0.15.0...0.15.1) (2026-07-27)

### Features

- add RTK capability, rename artifact-finish, simplify headroom ([e6f6378](https://github.com/uniqbit-ag/mate-cli/commit/e6f63786f147f7d3fea7ca9d765d3b894aee2f53))

### Bug Fixes

- guard direct OpenSpec archive commands ([8ec05c6](https://github.com/uniqbit-ag/mate-cli/commit/8ec05c608434244100ab4d5f046fbb693e57696c))

## [0.15.0](https://github.com/uniqbit-ag/mate-cli/compare/0.14.4...0.15.0) (2026-07-27)

## [0.15.0-canary.10](https://github.com/uniqbit-ag/mate-cli/compare/0.14.4...0.15.0) (2026-07-24)

## [0.15.0-canary.9](https://github.com/uniqbit-ag/mate-cli/compare/0.14.4...0.15.0) (2026-07-24)

### Bug Fixes

- unify linked-repo setup with companion flow and honor pinned path ([754c3c3](https://github.com/uniqbit-ag/mate-cli/commit/754c3c39d3a03d02c04486e4968512fcddb6c39b))

## [0.15.0-canary.8](https://github.com/uniqbit-ag/mate-cli/compare/0.14.4...0.15.0) (2026-07-24)

### Bug Fixes

- stabilize CLI execution and provider teardown ([50c29ed](https://github.com/uniqbit-ag/mate-cli/commit/50c29edfcab8ea4fafbdda2ca640bd438d2fee1b))

## [0.15.0-canary.7](https://github.com/uniqbit-ag/mate-cli/compare/0.14.4...0.15.0) (2026-07-24)

### Features

- added claude state folder to gitignore ([2db7b09](https://github.com/uniqbit-ag/mate-cli/commit/2db7b09dcc2be5968a8d976a82343407cda19f78))

## [0.15.0-canary.6](https://github.com/uniqbit-ag/mate-cli/compare/0.14.4...0.15.0) (2026-07-24)

## [0.15.0-canary.5](https://github.com/uniqbit-ag/mate-cli/compare/0.14.4...0.15.0) (2026-07-23)

## [0.15.0-canary.4](https://github.com/uniqbit-ag/mate-cli/compare/0.14.4...0.15.0) (2026-07-23)

### Features

- enforce update requirement before running commands ([8710592](https://github.com/uniqbit-ag/mate-cli/commit/871059257c433159067a52ea45de0f0fb45e30dc))

## [0.15.0-canary.3](https://github.com/uniqbit-ag/mate-cli/compare/0.14.4...0.15.0) (2026-07-23)

### Features

- add plugin-contributed CLI commands ([97c3697](https://github.com/uniqbit-ag/mate-cli/commit/97c3697fb6034bc4efa9fada3556999cb977b5ff))
- make self-update package and registry configurable ([ee9ba8d](https://github.com/uniqbit-ag/mate-cli/commit/ee9ba8db7e8a5438cea13098baba13bc84dbb791))

## [0.15.0-canary.2](https://github.com/uniqbit-ag/mate-cli/compare/0.14.4...0.15.0) (2026-07-22)

## [0.15.0-canary.1](https://github.com/uniqbit-ag/mate-cli/compare/0.14.4...0.15.0) (2026-07-22)

### Bug Fixes

- preserve capability-aware OpenCode guidance ([921f692](https://github.com/uniqbit-ag/mate-cli/commit/921f692bbd18e24009483992dc25f3ce4ebfd4e9))

## [0.15.0-canary.0](https://github.com/uniqbit-ag/mate-cli/compare/0.14.4...0.15.0) (2026-07-22)

### Features

- extract OpenCode integration into publishable packages ([afe3d29](https://github.com/uniqbit-ag/mate-cli/commit/afe3d2913882f8640f14fe87328566bde0889684))
- refine OpenSpec scope inheritance rules ([a556946](https://github.com/uniqbit-ag/mate-cli/commit/a556946489fd1fc02b048b91d37bb80d9e1aa4ca))
