<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-kit/readme/mate-horizontal-on-dark.svg">
    <img alt="mate" src="assets/logo-kit/readme/mate-horizontal-color.svg" width="320">
  </picture>
</h1>

Coding agents that already know your project.

> [!NOTE]
> mate 1.x is ready to use. A 1.x release may change commands, flags, or
> configuration in a breaking way. Every such change is announced in the
> [release notes](https://github.com/uniqbit-ag/mate-cli/releases).

## The Problem

Your team's AI work is invisible to the business.

- Product owners, business analysts, and developers all use AI to shape
  requirements, plans, and decisions.
- The results stay in private chats, local files, or scattered across code
  repositories the business side never opens.
- Teams spend extra effort aligning, and it gets harder to trace why something
  was built.

## The Idea

One shared source of truth for every role.

- A companion repository collects specifications, plans, and decisions in one
  place that every role can read and contribute to.
- Documentation comes for free: developers following the recommended mate
  workflow produce up-to-date specs as a by-product of delivery.
- The business sees what is being built and why, and every AI session starts
  from the same, current context.

## Install

```sh
npm install -g @uniqbit/mate
```

## Documentation

Quickstart, concepts, and the command reference are on the website:
**[uniqbit-ag.github.io/mate-cli](https://uniqbit-ag.github.io/mate-cli/)**

## Develop

Working on mate itself needs [Bun](https://bun.sh) and `make`. From a clone of
this repository:

```sh
make repo:install   # install workspace dependencies
make help           # list every target
make studio:dev     # rebuild Studio on change and serve it from source
```

Every target wraps a `bun run` script from the root `package.json`, which you
can also run directly.
