#!/usr/bin/env bash
printf 'mate-appliance: not opening %s — this container has no browser; reach it on the published port.\n' "${1:-a URL}" >&2
exit 0
